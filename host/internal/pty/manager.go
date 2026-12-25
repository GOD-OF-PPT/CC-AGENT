package pty

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	"cc-agent/host/internal/guard"
	"cc-agent/host/internal/power"
	"cc-agent/host/internal/protocol"
)

type OpenOptions struct {
	PtyID string
	Cwd   string
	Shell string
	Cols  int
	Rows  int
}

type platformSession interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
	WaitExitCode() int
}

type vtEscState uint8

const (
	vtEscNone vtEscState = iota
	vtEscSeen
	vtEscCSI
	vtEscSS3
	vtEscString
	vtEscStringEsc
)

const (
	maxLineInspectBytes  = 64 * 1024
	maxCSIBufBytes       = 32
	maxVTStringBytes     = 4096
	maxShellLexDepth     = 8
	maxBridgeParenExtra  = 16
	maxBridgeCtxBytes    = 96
	maxQuotedBridgeDepth = 3
)

type shellLexKind uint8

const (
	lexTop shellLexKind = iota
	lexSubParen
	lexBacktick
)

type shellLexFrame struct {
	kind       shellLexKind
	quote      byte
	quoteOff   int
	parenExtra int
	openOff    int
	lastCmdOff int
}

type shellLexState struct {
	frames     []shellLexFrame
	escaped    bool
	lastCmdOff int
}

type evictLexTracker struct {
	minShared           int
	minSharedReachedOff int
	firstUnquotedOff    int
	firstParenExtra     int
	lastSepOff          int
	lastSepParenExtra   int
	prevWordOff         int
	prevWordParenExtra  int
	curWordOff          int
	curWordParenExtra   int
	inWord              bool
}

func newEvictLexTracker(initDepth, evictStart int) evictLexTracker {
	return evictLexTracker{
		minShared:           initDepth,
		minSharedReachedOff: evictStart,
		firstUnquotedOff:    -1,
		lastSepOff:          -1,
		prevWordOff:         -1,
		curWordOff:          -1,
	}
}

func newShellLexState() shellLexState {
	return shellLexState{
		frames: []shellLexFrame{{kind: lexTop, quoteOff: -1, openOff: 0}},
	}
}

func (st *shellLexState) clone() shellLexState {
	frames := make([]shellLexFrame, len(st.frames))
	copy(frames, st.frames)
	return shellLexState{
		frames:     frames,
		escaped:    st.escaped,
		lastCmdOff: st.lastCmdOff,
	}
}

func (st *shellLexState) isTopUnquoted() bool {
	return len(st.frames) == 1 && st.frames[0].quote == 0 && !st.escaped
}

func (tr *evictLexTracker) syncDepthAndUnquoted(st *shellLexState, pos int) {
	if tr == nil {
		return
	}
	if len(st.frames) < tr.minShared {
		tr.minShared = len(st.frames)
		tr.minSharedReachedOff = pos
		tr.firstUnquotedOff = -1
		tr.lastSepOff = -1
		tr.prevWordOff = -1
		tr.curWordOff = -1
		tr.inWord = false
	}
	if len(st.frames) == tr.minShared {
		f := st.frames[tr.minShared-1]
		if f.quote == 0 && !st.escaped && tr.firstUnquotedOff < 0 {
			tr.firstUnquotedOff = pos
			tr.firstParenExtra = f.parenExtra
			tr.inWord = false
		}
	}
}

func (tr *evictLexTracker) recordSep(st *shellLexState, pos int) {
	top := &st.frames[len(st.frames)-1]
	top.lastCmdOff = pos
	if len(st.frames) == 1 {
		st.lastCmdOff = pos
	}
	if tr == nil || len(st.frames) != tr.minShared {
		return
	}
	f := st.frames[tr.minShared-1]
	if f.quote == 0 && !st.escaped {
		if tr.firstUnquotedOff < 0 {
			tr.firstUnquotedOff = pos
			tr.firstParenExtra = f.parenExtra
		}
		tr.lastSepOff = pos
		tr.lastSepParenExtra = f.parenExtra
		tr.prevWordOff = -1
		tr.curWordOff = -1
		tr.inWord = false
	}
}

func isUnquotedSepLead(buf []byte, i, end int) bool {
	c := buf[i]
	if c == ';' || c == '\n' || c == '\r' || c == '|' || c == '(' || c == ')' {
		return true
	}
	if c == '&' {
		if i+1 < end && buf[i+1] == '&' {
			return true
		}
		if i > 0 && buf[i-1] != '>' && buf[i-1] != '<' {
			return true
		}
	}
	return false
}

func advanceShellLexState(st *shellLexState, buf []byte, start, end int, tr *evictLexTracker) {
	tr.syncDepthAndUnquoted(st, start)
	for i := start; i < end; i++ {
		c := buf[i]
		top := &st.frames[len(st.frames)-1]
		if st.escaped {
			if c == '\r' && i+1 < end && buf[i+1] == '\n' {
				i++
			}
			st.escaped = false
			tr.syncDepthAndUnquoted(st, i+1)
			continue
		}
		if tr != nil && len(st.frames) == tr.minShared && top.quote == 0 {
			if c == ' ' || c == '\t' {
				tr.inWord = false
			} else if !isUnquotedSepLead(buf, i, end) && (top.kind != lexBacktick || c != '`') {
				if !tr.inWord {
					tr.prevWordOff = tr.curWordOff
					tr.prevWordParenExtra = tr.curWordParenExtra
					tr.curWordOff = i
					tr.curWordParenExtra = top.parenExtra
					tr.inWord = true
				}
			}
		}
		if top.kind == lexBacktick {
			inOuterDQ := len(st.frames) >= 2 && st.frames[len(st.frames)-2].quote == '"'
			if c == '\\' {
				if inOuterDQ && i+1 < end && buf[i+1] == '"' && top.quote != '\'' {
					i++
					if top.quote == '"' {
						top.quote = 0
						top.quoteOff = -1
						tr.syncDepthAndUnquoted(st, i+1)
					} else {
						top.quote = '"'
						top.quoteOff = i
					}
					continue
				}
				st.escaped = true
				continue
			}
			if c == '`' {
				if len(st.frames) > 1 {
					st.frames = st.frames[:len(st.frames)-1]
				}
				tr.syncDepthAndUnquoted(st, i+1)
				continue
			}
			if top.quote == '\'' {
				if c == '\'' {
					top.quote = 0
					top.quoteOff = -1
					tr.syncDepthAndUnquoted(st, i+1)
				}
				continue
			}
			if top.quote == '"' {
				if c == '"' {
					top.quote = 0
					top.quoteOff = -1
					tr.syncDepthAndUnquoted(st, i+1)
					continue
				}
				if c == '$' && i+1 < end && buf[i+1] == '(' {
					if len(st.frames) < maxShellLexDepth {
						st.frames = append(st.frames, shellLexFrame{kind: lexSubParen, quoteOff: -1, openOff: i})
					}
					i++
				}
				continue
			}
			if c == '\'' || c == '"' {
				top.quote = c
				top.quoteOff = i
				continue
			}
			if c == '$' && i+1 < end && buf[i+1] == '(' {
				if len(st.frames) < maxShellLexDepth {
					st.frames = append(st.frames, shellLexFrame{kind: lexSubParen, quoteOff: -1, openOff: i})
				}
				i++
				continue
			}
			if c == ';' || c == '\n' || c == '\r' || c == '|' || c == '(' || c == ')' {
				if c == '|' && i+1 < end && buf[i+1] == '|' {
					i++
				}
				tr.recordSep(st, i+1)
			} else if c == '&' {
				if i+1 < end && buf[i+1] == '&' {
					i++
					tr.recordSep(st, i+1)
				} else if i > 0 && buf[i-1] != '>' && buf[i-1] != '<' {
					tr.recordSep(st, i+1)
				}
			}
			continue
		}
		if top.quote == '\'' {
			if c == '\'' {
				top.quote = 0
				top.quoteOff = -1
				tr.syncDepthAndUnquoted(st, i+1)
			}
			continue
		}
		if c == '\\' {
			st.escaped = true
			continue
		}
		if top.quote == '"' {
			if c == '"' {
				top.quote = 0
				top.quoteOff = -1
				tr.syncDepthAndUnquoted(st, i+1)
				continue
			}
			if c == '$' && i+1 < end && buf[i+1] == '(' {
				if len(st.frames) < maxShellLexDepth {
					st.frames = append(st.frames, shellLexFrame{kind: lexSubParen, quoteOff: -1, openOff: i})
				}
				i++
				continue
			}
			if c == '`' {
				if len(st.frames) < maxShellLexDepth {
					st.frames = append(st.frames, shellLexFrame{kind: lexBacktick, quoteOff: -1, openOff: i})
				}
				continue
			}
			continue
		}
		if c == '\'' || c == '"' {
			top.quote = c
			top.quoteOff = i
			continue
		}
		if c == '$' && i+1 < end && buf[i+1] == '(' {
			if len(st.frames) < maxShellLexDepth {
				st.frames = append(st.frames, shellLexFrame{kind: lexSubParen, quoteOff: -1, openOff: i})
			}
			i++
			continue
		}
		if c == '`' {
			if len(st.frames) < maxShellLexDepth {
				st.frames = append(st.frames, shellLexFrame{kind: lexBacktick, quoteOff: -1, openOff: i})
			}
			continue
		}
		if top.kind == lexSubParen {
			if c == '(' {
				top.parenExtra++
				tr.recordSep(st, i+1)
				continue
			} else if c == ')' {
				if top.parenExtra > 0 {
					top.parenExtra--
					tr.recordSep(st, i+1)
				} else if len(st.frames) > 1 {
					st.frames = st.frames[:len(st.frames)-1]
					tr.syncDepthAndUnquoted(st, i+1)
				}
				continue
			}
		}
		if c == ';' || c == '\n' || c == '\r' || c == '|' || c == '(' || c == ')' {
			if c == '|' && i+1 < end && buf[i+1] == '|' {
				i++
			}
			tr.recordSep(st, i+1)
		} else if c == '&' {
			if i+1 < end && buf[i+1] == '&' {
				i++
				tr.recordSep(st, i+1)
			} else if i > 0 && buf[i-1] != '>' && buf[i-1] != '<' {
				tr.recordSep(st, i+1)
			}
		}
	}
}

func scanShellLexState(buf []byte) shellLexState {
	st := newShellLexState()
	advanceShellLexState(&st, buf, 0, len(buf), nil)
	return st
}

func capParenExtra(n int) int {
	if n > maxBridgeParenExtra {
		return maxBridgeParenExtra
	}
	return n
}

func appendFrameQuoteDelim(out []byte, frames []shellLexFrame, idx int, q byte) []byte {
	if q == 0 {
		return out
	}
	if q == '"' && idx > 0 && frames[idx].kind == lexBacktick && frames[idx-1].quote == '"' {
		return append(out, '\\', '"')
	}
	return append(out, q)
}

func closeLexFrameAt(out []byte, frames []shellLexFrame, idx int) []byte {
	f := frames[idx]
	out = appendFrameQuoteDelim(out, frames, idx, f.quote)
	if f.kind == lexSubParen {
		extra := capParenExtra(f.parenExtra)
		for p := 0; p <= extra; p++ {
			out = append(out, ')')
		}
	} else if f.kind == lexBacktick {
		out = append(out, '`')
	}
	return out
}

func unwindLexStateToTop(out []byte, st shellLexState) []byte {
	if st.escaped {
		out = append(out, ' ')
	}
	for k := len(st.frames) - 1; k >= 0; k-- {
		out = closeLexFrameAt(out, st.frames, k)
	}
	return out
}

func hasParenExtraOverflow(from, to shellLexState, shared int) bool {
	for k := shared; k < len(from.frames); k++ {
		if from.frames[k].kind == lexSubParen && from.frames[k].parenExtra > maxBridgeParenExtra {
			return true
		}
	}
	for k := shared; k < len(to.frames); k++ {
		if to.frames[k].kind == lexSubParen && to.frames[k].parenExtra > maxBridgeParenExtra {
			return true
		}
	}
	af, bf := from.frames[shared-1], to.frames[shared-1]
	if af.kind == lexSubParen {
		diff := af.parenExtra - bf.parenExtra
		if diff < 0 {
			diff = -diff
		}
		if diff > maxBridgeParenExtra {
			return true
		}
	}
	return false
}

func openLexFramesFrom(out []byte, allFrames []shellLexFrame, startIdx int) []byte {
	for idx := startIdx; idx < len(allFrames); idx++ {
		f := allFrames[idx]
		if f.kind == lexSubParen {
			out = append(out, '$', '(')
			extra := capParenExtra(f.parenExtra)
			for p := 0; p < extra; p++ {
				out = append(out, '(')
			}
		} else if f.kind == lexBacktick {
			out = append(out, '`')
		}
		out = appendFrameQuoteDelim(out, allFrames, idx, f.quote)
	}
	return out
}

func transitionLexState(out []byte, from, to shellLexState) []byte {
	shared := 1
	maxShared := len(from.frames)
	if len(to.frames) < maxShared {
		maxShared = len(to.frames)
	}
	for shared < maxShared {
		af := from.frames[shared-1]
		bf := to.frames[shared-1]
		if af.quote != bf.quote || (af.quote != 0 && af.quoteOff != bf.quoteOff) {
			break
		}
		nextA := from.frames[shared]
		nextB := to.frames[shared]
		if nextA.kind != nextB.kind || nextA.openOff != nextB.openOff {
			break
		}
		shared++
	}
	if hasParenExtraOverflow(from, to, shared) && ((len(from.frames) > 1 && from.frames[0].quote != 0) || (len(to.frames) > 1 && to.frames[0].quote != 0)) {
		out = unwindLexStateToTop(out, from)
		out = append(out, ';', ' ')
		if len(to.frames) > 1 {
			stripped := to.clone()
			stripped.frames[0].quote = 0
			stripped.frames[0].quoteOff = -1
			out = openLexFramesFrom(out, stripped.frames, 1)
		} else if to.frames[0].quote != 0 {
			out = append(out, to.frames[0].quote)
		}
		if to.escaped {
			out = append(out, '\\')
		}
		return out
	}
	if from.escaped {
		out = append(out, ' ')
	}
	for k := len(from.frames) - 1; k >= shared; k-- {
		out = closeLexFrameAt(out, from.frames, k)
	}
	af := from.frames[shared-1]
	bf := to.frames[shared-1]
	if af.quote != 0 && af.quote == bf.quote && af.quoteOff == bf.quoteOff {
		out = append(out, ' ')
	} else {
		out = appendFrameQuoteDelim(out, from.frames, shared-1, af.quote)
		if af.kind == lexSubParen && af.parenExtra > bf.parenExtra {
			diff := capParenExtra(af.parenExtra - bf.parenExtra)
			for p := 0; p < diff; p++ {
				out = append(out, ')')
			}
		}
		out = append(out, ' ')
		if bf.kind == lexSubParen && bf.parenExtra > af.parenExtra {
			diff := capParenExtra(bf.parenExtra - af.parenExtra)
			for p := 0; p < diff; p++ {
				out = append(out, '(')
			}
		}
		out = appendFrameQuoteDelim(out, to.frames, shared-1, bf.quote)
	}
	out = openLexFramesFrom(out, to.frames, shared)
	if to.escaped {
		out = append(out, '\\')
	}
	return out
}

func unescapeQuotedSpan(buf []byte, quote byte, inOuterDQBacktick bool, contentStart, spanStart, spanEnd int) ([]byte, int) {
	if quote == '\'' && !inOuterDQBacktick {
		rel := spanStart - contentStart
		if rel < 0 {
			rel = 0
		}
		if rel > spanEnd-contentStart {
			rel = spanEnd - contentStart
		}
		return buf[contentStart:spanEnd], rel
	}
	inner := make([]byte, 0, spanEnd-contentStart)
	innerSpanStart := -1
	for i := contentStart; i < spanEnd; i++ {
		if innerSpanStart < 0 && i >= spanStart {
			innerSpanStart = len(inner)
		}
		c := buf[i]
		if c == '\\' && i+1 < spanEnd {
			next := buf[i+1]
			if quote == '"' {
				if next == '\n' {
					i++
					continue
				}
				if next == '\r' {
					if i+2 < spanEnd && buf[i+2] == '\n' {
						i += 2
					} else {
						i++
					}
					continue
				}
				if next == '"' || next == '\\' || next == '$' || next == '`' {
					inner = append(inner, next)
					i++
					continue
				}
			} else if inOuterDQBacktick && (next == '"' || next == '\\' || next == '$' || next == '`') {
				inner = append(inner, next)
				i++
				continue
			}
		}
		inner = append(inner, c)
	}
	if innerSpanStart < 0 {
		innerSpanStart = len(inner)
	}
	return inner, innerSpanStart
}

func escapeForEnclosingQuote(out, raw []byte, frames []shellLexFrame) []byte {
	f := frames[len(frames)-1]
	inBacktick := false
	backtickInDQ := false
	for k := len(frames) - 1; k >= 0; k-- {
		if frames[k].kind == lexSubParen {
			break
		}
		if frames[k].kind == lexBacktick {
			inBacktick = true
			if k > 0 && frames[k-1].quote == '"' {
				backtickInDQ = true
			}
			break
		}
	}
	if f.quote == '"' {
		for _, b := range raw {
			if b == '"' && inBacktick && backtickInDQ {
				out = append(out, '\\', '\\', '\\', '"')
			} else if b == '\\' && inBacktick {
				out = append(out, '\\', '\\', '\\', '\\')
			} else if b == '\\' || b == '"' || b == '$' || b == '`' {
				out = append(out, '\\', b)
			} else {
				out = append(out, b)
			}
		}
		return out
	}
	if f.quote == '\'' {
		for _, b := range raw {
			if b == '\'' {
				out = append(out, '\'', '\\', '\'', '\'')
			} else if inBacktick && (b == '`' || b == '\\' || b == '$') {
				out = append(out, '\\', b)
			} else if inBacktick && backtickInDQ && b == '"' {
				out = append(out, '\\', '"')
			} else {
				out = append(out, b)
			}
		}
		return out
	}
	return append(out, raw...)
}

func clampCtxSliceEnd(buf []byte, start, end, limit int) int {
	ctxEnd := start + limit
	if ctxEnd > end {
		ctxEnd = end
	}
	if ctxEnd < end && ctxEnd > start && buf[ctxEnd-1] == '$' && buf[ctxEnd] == '(' {
		ctxEnd++
	}
	for ctxEnd > start && ctxEnd < end && (buf[ctxEnd]&0xc0) == 0x80 {
		ctxEnd--
	}
	return ctxEnd
}

func adjustParenDelta(out []byte, fromParen, toParen int) []byte {
	if fromParen > toParen {
		diff := capParenExtra(fromParen - toParen)
		for p := 0; p < diff; p++ {
			out = append(out, ')')
		}
	} else if toParen > fromParen {
		diff := capParenExtra(toParen - fromParen)
		for p := 0; p < diff; p++ {
			out = append(out, '(')
		}
	}
	return out
}

func buildLexBridge(buf []byte, evictStart, evictEnd int) []byte {
	return buildLexBridgeDepth(buf, evictStart, evictEnd, 0)
}

func buildLexBridgeDepth(buf []byte, evictStart, evictEnd, depth int) []byte {
	st := newShellLexState()
	advanceShellLexState(&st, buf, 0, evictStart, nil)
	hState := st.clone()

	tr := newEvictLexTracker(len(hState.frames), evictStart)
	advanceShellLexState(&st, buf, evictStart, evictEnd, &tr)
	tState := st

	fIdx := tr.minShared - 1
	out := make([]byte, 0, 48)

	if tr.firstUnquotedOff < 0 {
		hf := hState.frames[fIdx]
		tf := tState.frames[fIdx]
		if depth < maxQuotedBridgeDepth && hf.quote != 0 && hf.quote == tf.quote && hf.quoteOff == tf.quoteOff && hf.quoteOff >= 0 {
			contentStart := hf.quoteOff + 1
			if hf.quote == '"' && fIdx > 0 && hf.kind == lexBacktick && hState.frames[fIdx-1].quote == '"' {
				contentStart = hf.quoteOff + 1
			}
			spanStart := tr.minSharedReachedOff
			if len(hState.frames) > tr.minShared {
				if hState.escaped {
					out = append(out, ' ')
				}
				for k := len(hState.frames) - 1; k >= tr.minShared; k-- {
					out = closeLexFrameAt(out, hState.frames, k)
				}
			} else if hState.escaped {
				out = append(out, ' ')
				if spanStart < evictEnd {
					if buf[spanStart] == '\r' && spanStart+1 < evictEnd && buf[spanStart+1] == '\n' {
						spanStart += 2
					} else {
						spanStart++
					}
				}
			}
			spanEnd := evictEnd
			if len(tState.frames) > tr.minShared {
				spanEnd = tState.frames[tr.minShared].openOff
			} else if tState.escaped && spanEnd > spanStart {
				spanEnd--
			}
			if contentStart <= spanStart && spanStart < spanEnd && spanEnd <= evictEnd {
				inOuterDQBT := fIdx > 0 && hf.kind == lexBacktick && hState.frames[fIdx-1].quote == '"'
				innerBuf, innerStart := unescapeQuotedSpan(buf, hf.quote, inOuterDQBT, contentStart, spanStart, spanEnd)
				if innerStart < len(innerBuf) {
					innerBridge := buildLexBridgeDepth(innerBuf, innerStart, len(innerBuf), depth+1)
					out = escapeForEnclosingQuote(out, innerBridge, hState.frames[:tr.minShared])
				}
			}
			midFrames := make([]shellLexFrame, tr.minShared)
			copy(midFrames, hState.frames[:tr.minShared])
			return transitionLexState(out, shellLexState{frames: midFrames}, tState)
		}
		return transitionLexState(out, hState, tState)
	}

	anchorOff := tr.firstUnquotedOff
	anchorParen := tr.firstParenExtra
	hasSep := tr.lastSepOff >= evictStart
	if hasSep {
		anchorOff = tr.lastSepOff
		anchorParen = tr.lastSepParenExtra
	}

	anchorFrames := make([]shellLexFrame, tr.minShared)
	copy(anchorFrames, hState.frames[:tr.minShared])
	anchorFrames[fIdx].quote = 0
	anchorFrames[fIdx].quoteOff = -1
	anchorFrames[fIdx].parenExtra = anchorParen
	anchorState := shellLexState{frames: anchorFrames}

	parenOverflowToTop := fIdx > 0 && hState.frames[0].quote != 0 &&
		(hasParenExtraOverflow(hState, anchorState, tr.minShared) || hasParenExtraOverflow(anchorState, tState, tr.minShared))

	if parenOverflowToTop {
		out = unwindLexStateToTop(out, hState)
		out = append(out, ';', ' ')
		anchorState.frames[0].quote = 0
		anchorState.frames[0].quoteOff = -1
		out = openLexFramesFrom(out, anchorState.frames, 1)
	} else {
		if hState.escaped {
			out = append(out, ' ')
		}
		for k := len(hState.frames) - 1; k > fIdx; k-- {
			out = closeLexFrameAt(out, hState.frames, k)
		}
		out = appendFrameQuoteDelim(out, hState.frames, fIdx, hState.frames[fIdx].quote)
		if hState.frames[fIdx].kind == lexSubParen {
			out = adjustParenDelta(out, hState.frames[fIdx].parenExtra, anchorParen)
		}
		if hasSep {
			out = append(out, ';', ' ')
		} else {
			midSameWord := len(hState.frames) == tr.minShared &&
				hState.frames[fIdx].quote == 0 &&
				!hState.escaped &&
				(hState.frames[fIdx].kind != lexSubParen || hState.frames[fIdx].parenExtra == anchorParen) &&
				anchorOff == evictStart &&
				evictStart < evictEnd &&
				buf[evictStart] != ' ' && buf[evictStart] != '\t'
			if !midSameWord {
				out = append(out, ' ')
			}
		}
	}

	ctxStart := anchorOff
	for ctxStart < evictEnd && (buf[ctxStart] == ' ' || buf[ctxStart] == '\t') {
		ctxStart++
	}
	midState := anchorState.clone()
	if ctxStart < evictEnd {
		ctxEnd := clampCtxSliceEnd(buf, ctxStart, evictEnd, maxBridgeCtxBytes)
		advanceShellLexState(&midState, buf, ctxStart, ctxEnd, nil)
		out = append(out, buf[ctxStart:ctxEnd]...)
		if ctxEnd == evictEnd {
			return out
		}
		if len(midState.frames) == tr.minShared && midState.frames[fIdx].quote == 0 && !midState.escaped {
			tailOff, tailParen := tr.curWordOff, tr.curWordParenExtra
			if tr.prevWordOff > ctxEnd && (tr.curWordOff < 0 || tr.curWordOff-tr.prevWordOff <= maxBridgeCtxBytes/2) {
				tailOff, tailParen = tr.prevWordOff, tr.prevWordParenExtra
			}
			if tailOff > ctxEnd && tailOff < evictEnd {
				if midState.frames[fIdx].kind == lexSubParen {
					out = adjustParenDelta(out, midState.frames[fIdx].parenExtra, tailParen)
					midState.frames[fIdx].parenExtra = tailParen
				}
				out = append(out, ' ')
				tailEnd := clampCtxSliceEnd(buf, tailOff, evictEnd, maxBridgeCtxBytes)
				advanceShellLexState(&midState, buf, tailOff, tailEnd, nil)
				out = append(out, buf[tailOff:tailEnd]...)
				if tailEnd == evictEnd {
					return out
				}
			}
		}
	}
	tTarget := tState
	if parenOverflowToTop && len(tState.frames) > 1 {
		tTarget = tState.clone()
		tTarget.frames[0].quote = 0
		tTarget.frames[0].quoteOff = -1
	}
	return transitionLexState(out, midState, tTarget)
}

type managedSession struct {
	id                  string
	plat                platformSession
	lineMu              sync.Mutex
	lineBuf             []byte
	lineCursor          int
	lineEditFloor       int
	overflowDecision    *guard.Decision
	lastWasContCR       bool
	escState            vtEscState
	csiBuf              []byte
	vtStringLen         int
	inBracketedPaste    bool
	ptyInBracketedPaste bool
	sentOnLine          bool
	closed              bool
}

func (s *managedSession) resetLine() {
	s.lineBuf = s.lineBuf[:0]
	s.lineCursor = 0
	s.lineEditFloor = 0
	s.overflowDecision = nil
	s.lastWasContCR = false
	s.sentOnLine = false
}

func (s *managedSession) clampCursor() {
	if s.lineEditFloor < 0 {
		s.lineEditFloor = 0
	} else if s.lineEditFloor > len(s.lineBuf) {
		s.lineEditFloor = len(s.lineBuf)
	}
	if s.lineCursor < s.lineEditFloor {
		s.lineCursor = s.lineEditFloor
	} else if s.lineCursor > len(s.lineBuf) {
		s.lineCursor = len(s.lineBuf)
	}
}

func isTwoByteBoundaryLead(buf []byte, cut int) bool {
	if cut <= 1 || cut >= len(buf) {
		return false
	}
	prev, next := buf[cut-1], buf[cut]
	return (prev == '$' && next == '(') ||
		(prev == '\r' && next == '\n') ||
		(prev == '|' && next == '|') ||
		(prev == '&' && next == '&')
}

func unwindDeepClosingSuffix(buf []byte, st shellLexState, depth int) []byte {
	var suffix []byte
	topIdx := len(st.frames) - 1
	top := st.frames[topIdx]
	if depth < maxQuotedBridgeDepth && top.quote != 0 && top.quoteOff >= 0 && top.quoteOff+1 < len(buf) {
		end := len(buf)
		if st.escaped && end > top.quoteOff+1 {
			end--
		}
		inOuterDQBT := topIdx > 0 && top.kind == lexBacktick && st.frames[topIdx-1].quote == '"'
		innerBuf, _ := unescapeQuotedSpan(buf, top.quote, inOuterDQBT, top.quoteOff+1, top.quoteOff+1, end)
		innerSt := scanShellLexState(innerBuf)
		if !innerSt.isTopUnquoted() {
			innerClose := unwindDeepClosingSuffix(innerBuf, innerSt, depth+1)
			if st.escaped {
				suffix = append(suffix, ' ')
				st.escaped = false
			}
			suffix = escapeForEnclosingQuote(suffix, innerClose, st.frames)
		}
	}
	return unwindLexStateToTop(suffix, st)
}

func (s *managedSession) latchOverflowDecision() {
	if dec := guard.CheckCommand(string(s.lineBuf)); !dec.Allowed {
		s.overflowDecision = &dec
		return
	}
	st := scanShellLexState(s.lineBuf)
	if st.isTopUnquoted() {
		return
	}
	snap := make([]byte, len(s.lineBuf), len(s.lineBuf)+96)
	copy(snap, s.lineBuf)
	snap = append(snap, unwindDeepClosingSuffix(s.lineBuf, st, 0)...)
	if dec := guard.CheckCommand(string(snap)); !dec.Allowed {
		s.overflowDecision = &dec
		return
	}
	for k := 1; k < len(st.frames); k++ {
		f := st.frames[k]
		if f.kind == lexSubParen && f.parenExtra > maxBridgeParenExtra && f.openOff+2 <= len(s.lineBuf) {
			sub := s.lineBuf[f.openOff+2:]
			subSnap := make([]byte, len(sub), len(sub)+64)
			copy(subSnap, sub)
			subSnap = unwindLexStateToTop(subSnap, shellLexState{
				frames:  st.frames[k:],
				escaped: st.escaped,
			})
			if dec := guard.CheckCommand(string(subSnap)); !dec.Allowed {
				s.overflowDecision = &dec
				return
			}
		}
	}
}

func alignEvictWindow(buf []byte, evictStart, evictEnd int) (int, int) {
	for evictStart > 0 && (buf[evictStart]&0xc0) == 0x80 {
		evictStart--
	}
	if isTwoByteBoundaryLead(buf, evictStart) {
		evictStart--
	}
	for evictEnd < len(buf) && (buf[evictEnd]&0xc0) == 0x80 {
		evictEnd++
	}
	if isTwoByteBoundaryLead(buf, evictEnd) {
		evictEnd++
	}
	return evictStart, evictEnd
}

func (s *managedSession) insertLineByte(b byte) {
	s.clampCursor()
	if len(s.lineBuf) >= maxLineInspectBytes {
		if s.overflowDecision == nil {
			s.latchOverflowDecision()
		}
		dropTarget := maxLineInspectBytes / 4
		var evictStart, evictEnd int
		switch {
		case s.lineCursor >= maxLineInspectBytes-dropTarget+4096:
			evictStart = maxLineInspectBytes / 2
			evictEnd = evictStart + dropTarget
		case s.lineCursor >= maxLineInspectBytes/2+4096:
			evictStart = dropTarget
			evictEnd = evictStart + dropTarget
		default:
			evictStart = maxLineInspectBytes/2 + 8192
			evictEnd = evictStart + dropTarget
		}
		if evictEnd > len(s.lineBuf) {
			evictEnd = len(s.lineBuf)
		}
		evictStart, evictEnd = alignEvictWindow(s.lineBuf, evictStart, evictEnd)

		bridge := buildLexBridge(s.lineBuf, evictStart, evictEnd)
		minDrop := (len(s.lineBuf) - maxLineInspectBytes) + dropTarget/2 + 1
		if (evictEnd-evictStart)-len(bridge) < minDrop {
			need := len(bridge) + minDrop
			if need >= len(s.lineBuf) {
				evictStart, evictEnd = 0, len(s.lineBuf)
			} else if evictStart+need <= len(s.lineBuf) {
				evictEnd = evictStart + need
			} else {
				evictEnd = len(s.lineBuf)
				evictStart = evictEnd - need
			}
			evictStart, evictEnd = alignEvictWindow(s.lineBuf, evictStart, evictEnd)
			bridge = buildLexBridge(s.lineBuf, evictStart, evictEnd)
			if maxBridge := (evictEnd - evictStart) - minDrop; maxBridge >= 0 && len(bridge) > maxBridge {
				bridge = bridge[:maxBridge]
			}
		}

		keep := make([]byte, 0, evictStart+len(bridge)+(len(s.lineBuf)-evictEnd)+1)
		keep = append(keep, s.lineBuf[:evictStart]...)
		keep = append(keep, bridge...)
		keep = append(keep, s.lineBuf[evictEnd:]...)

		dropped := (evictEnd - evictStart) - len(bridge)
		s.lineBuf = keep
		if s.lineCursor >= evictEnd {
			s.lineCursor -= dropped
		} else if s.lineCursor > evictStart {
			s.lineCursor = evictStart + len(bridge)
		}
		if s.lineEditFloor >= evictEnd {
			s.lineEditFloor -= dropped
		} else if s.lineEditFloor > evictStart {
			s.lineEditFloor = evictStart + len(bridge)
		}
		s.clampCursor()
	}
	if s.lineCursor == len(s.lineBuf) {
		s.lineBuf = append(s.lineBuf, b)
	} else {
		s.lineBuf = append(s.lineBuf, 0)
		copy(s.lineBuf[s.lineCursor+1:], s.lineBuf[s.lineCursor:])
		s.lineBuf[s.lineCursor] = b
	}
	s.lineCursor++
}

func prevRuneIdx(buf []byte, idx int) int {
	if idx <= 0 {
		return 0
	}
	if idx > len(buf) {
		idx = len(buf)
	}
	i := idx - 1
	for i > 0 && (buf[i]&0xc0) == 0x80 && idx-i < 4 {
		i--
	}
	return i
}

func nextRuneIdx(buf []byte, idx int) int {
	if idx >= len(buf) {
		return len(buf)
	}
	if idx < 0 {
		idx = 0
	}
	_, size := utf8.DecodeRune(buf[idx:])
	if size <= 0 {
		size = 1
	}
	if idx+size > len(buf) {
		return len(buf)
	}
	return idx + size
}

func isWordByte(b byte) bool {
	return b != ' ' && b != '\t' && b != '\n' && b != '\r'
}

func prevWordIdx(buf []byte, idx int) int {
	if idx <= 0 {
		return 0
	}
	if idx > len(buf) {
		idx = len(buf)
	}
	i := idx
	for i > 0 && !isWordByte(buf[i-1]) {
		i--
	}
	for i > 0 && isWordByte(buf[i-1]) {
		i--
	}
	return i
}

func nextWordIdx(buf []byte, idx int) int {
	if idx >= len(buf) {
		return len(buf)
	}
	if idx < 0 {
		idx = 0
	}
	i := idx
	for i < len(buf) && !isWordByte(buf[i]) {
		i++
	}
	for i < len(buf) && isWordByte(buf[i]) {
		i++
	}
	return i
}

func (s *managedSession) deleteBackwardRune() {
	s.clampCursor()
	if s.lineCursor <= s.lineEditFloor {
		return
	}
	prev := s.lineEditFloor + prevRuneIdx(s.lineBuf[s.lineEditFloor:], s.lineCursor-s.lineEditFloor)
	s.lineBuf = append(s.lineBuf[:prev], s.lineBuf[s.lineCursor:]...)
	s.lineCursor = prev
}

func (s *managedSession) deleteForwardRune() {
	s.clampCursor()
	if s.lineCursor >= len(s.lineBuf) {
		return
	}
	next := nextRuneIdx(s.lineBuf, s.lineCursor)
	s.lineBuf = append(s.lineBuf[:s.lineCursor], s.lineBuf[next:]...)
}

func (s *managedSession) deleteBackwardWord() {
	s.clampCursor()
	if s.lineCursor <= s.lineEditFloor {
		return
	}
	prev := s.lineEditFloor + prevWordIdx(s.lineBuf[s.lineEditFloor:], s.lineCursor-s.lineEditFloor)
	s.lineBuf = append(s.lineBuf[:prev], s.lineBuf[s.lineCursor:]...)
	s.lineCursor = prev
}

func (s *managedSession) killToLineEnd() {
	s.clampCursor()
	s.lineBuf = s.lineBuf[:s.lineCursor]
	if s.lineEditFloor == 0 && len(s.lineBuf) == 0 {
		s.overflowDecision = nil
	}
}

func parseCSICountAndMod(params string) (int, int) {
	if params == "" {
		return 1, 0
	}
	parts := strings.Split(params, ";")
	count := 1
	if n, err := strconv.Atoi(parts[0]); err == nil && n > 0 {
		if n > maxLineInspectBytes {
			n = maxLineInspectBytes
		}
		count = n
	}
	mod := 0
	if len(parts) >= 2 {
		if m, err := strconv.Atoi(parts[1]); err == nil && m > 0 {
			mod = m
		}
	}
	return count, mod
}

func (s *managedSession) handleCSI(params string, final byte) {
	switch final {
	case '~':
		code := params
		if semi := strings.IndexByte(params, ';'); semi >= 0 {
			code = params[:semi]
		}
		switch code {
		case "200":
			s.inBracketedPaste = true
		case "201":
			s.inBracketedPaste = false
		case "1", "7":
			if !s.inBracketedPaste {
				s.clampCursor()
				s.lineCursor = s.lineEditFloor
			}
		case "4", "8":
			if !s.inBracketedPaste {
				s.lineCursor = len(s.lineBuf)
			}
		case "3":
			if !s.inBracketedPaste {
				s.deleteForwardRune()
			}
		}
	case 'D':
		if !s.inBracketedPaste {
			s.clampCursor()
			count, mod := parseCSICountAndMod(params)
			for i := 0; i < count && s.lineCursor > s.lineEditFloor; i++ {
				if mod == 3 || mod == 5 {
					s.lineCursor = s.lineEditFloor + prevWordIdx(s.lineBuf[s.lineEditFloor:], s.lineCursor-s.lineEditFloor)
				} else {
					s.lineCursor = s.lineEditFloor + prevRuneIdx(s.lineBuf[s.lineEditFloor:], s.lineCursor-s.lineEditFloor)
				}
			}
		}
	case 'C':
		if !s.inBracketedPaste {
			s.clampCursor()
			count, mod := parseCSICountAndMod(params)
			for i := 0; i < count && s.lineCursor < len(s.lineBuf); i++ {
				if mod == 3 || mod == 5 {
					s.lineCursor = nextWordIdx(s.lineBuf, s.lineCursor)
				} else {
					s.lineCursor = nextRuneIdx(s.lineBuf, s.lineCursor)
				}
			}
		}
	case 'H':
		if !s.inBracketedPaste {
			s.clampCursor()
			s.lineCursor = s.lineEditFloor
		}
	case 'F':
		if !s.inBracketedPaste {
			s.lineCursor = len(s.lineBuf)
		}
	}
}

func (s *managedSession) handleSS3(final byte) {
	if s.inBracketedPaste {
		return
	}
	switch final {
	case 'D':
		s.clampCursor()
		s.lineCursor = s.lineEditFloor + prevRuneIdx(s.lineBuf[s.lineEditFloor:], s.lineCursor-s.lineEditFloor)
	case 'C':
		s.clampCursor()
		s.lineCursor = nextRuneIdx(s.lineBuf, s.lineCursor)
	case 'H':
		s.clampCursor()
		s.lineCursor = s.lineEditFloor
	case 'F':
		s.lineCursor = len(s.lineBuf)
	}
}

type OutputCallback func(ev protocol.PtyOutputEvent)

// Manager owns active interactive PTY sessions, coordinates sleep inhibition
// (FR-HOST-05) and enforces shutdown/reboot hard guard (FR-HOST-06).
type Manager struct {
	hostID    string
	inhibitor *power.Inhibitor
	onOutput  OutputCallback

	mu       sync.Mutex
	sessions map[string]*managedSession
	opening  map[string]struct{}
}

func NewManager(hostID string, inhibitor *power.Inhibitor, onOutput OutputCallback) *Manager {
	return &Manager{
		hostID:    hostID,
		inhibitor: inhibitor,
		onOutput:  onOutput,
		sessions:  make(map[string]*managedSession),
		opening:   make(map[string]struct{}),
	}
}

func (m *Manager) ActiveCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.sessions)
}

func (m *Manager) Open(opts OpenOptions) error {
	if opts.PtyID == "" {
		return errors.New("ptyId is required")
	}
	if opts.Shell != "" {
		if dec := guard.CheckCommand(opts.Shell); !dec.Allowed {
			return fmt.Errorf("shell blocked by power guard (%s): %s", dec.Rule, dec.Reason)
		}
	}
	if opts.Cols <= 0 {
		opts.Cols = 80
	}
	if opts.Rows <= 0 {
		opts.Rows = 24
	}

	m.mu.Lock()
	if _, exists := m.sessions[opts.PtyID]; exists {
		m.mu.Unlock()
		return fmt.Errorf("pty session %s already open", opts.PtyID)
	}
	if m.opening == nil {
		m.opening = make(map[string]struct{})
	}
	if _, busy := m.opening[opts.PtyID]; busy {
		m.mu.Unlock()
		return fmt.Errorf("pty session %s already open", opts.PtyID)
	}
	m.opening[opts.PtyID] = struct{}{}
	m.mu.Unlock()

	plat, err := startPlatformPTY(opts)
	if err != nil {
		m.mu.Lock()
		delete(m.opening, opts.PtyID)
		m.mu.Unlock()
		return err
	}

	if m.inhibitor != nil {
		_ = m.inhibitor.Acquire()
	}

	sess := &managedSession{
		id:   opts.PtyID,
		plat: plat,
	}

	m.mu.Lock()
	delete(m.opening, opts.PtyID)
	m.sessions[opts.PtyID] = sess
	m.mu.Unlock()

	go m.readLoop(sess)
	return nil
}

func (m *Manager) readLoop(sess *managedSession) {
	buf := make([]byte, 4096)
	for {
		n, err := sess.plat.Read(buf)
		if n > 0 && m.onOutput != nil {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			m.onOutput(protocol.PtyOutputEvent{
				PtyID:      sess.id,
				HostID:     m.hostID,
				DataBase64: base64.StdEncoding.EncodeToString(chunk),
			})
		}
		if err != nil {
			break
		}
	}

	exitCode := int64(sess.plat.WaitExitCode())
	_ = sess.plat.Close()

	m.mu.Lock()
	cur, existed := m.sessions[sess.id]
	same := existed && cur == sess
	if same {
		delete(m.sessions, sess.id)
	}
	sess.closed = true
	m.mu.Unlock()

	if same && m.inhibitor != nil {
		_ = m.inhibitor.Release()
	}

	if m.onOutput != nil {
		m.onOutput(protocol.PtyOutputEvent{
			PtyID:    sess.id,
			HostID:   m.hostID,
			Closed:   true,
			ExitCode: &exitCode,
		})
	}
}

func (m *Manager) WriteBase64(ptyID, dataBase64 string) error {
	raw, err := base64.StdEncoding.DecodeString(dataBase64)
	if err != nil {
		return fmt.Errorf("decode pty input: %w", err)
	}
	return m.Write(ptyID, raw)
}

// Write inspects completed interactive lines against guard.CheckCommand before
// delivering newline/enter bytes to the PTY (FR-HOST-06).
func (m *Manager) Write(ptyID string, data []byte) error {
	m.mu.Lock()
	sess, ok := m.sessions[ptyID]
	m.mu.Unlock()
	if !ok {
		return fmt.Errorf("pty session %s not found", ptyID)
	}

	sess.lineMu.Lock()
	defer sess.lineMu.Unlock()

	forward := make([]byte, 0, len(data))
	for _, b := range data {
		// Advance VT/ANSI input escape state machine first so Bracketed Paste
		// (\x1b[200~...\x1b[201~), CSI cursor sequences (\x1b[D, \x1b[3~), SS3,
		// and OSC frames never pollute command tokens or swallow newlines.
		if sess.escState != vtEscNone {
			reprocessGround := false
			switch sess.escState {
			case vtEscSeen:
				switch b {
				case '[':
					sess.escState = vtEscCSI
					sess.csiBuf = sess.csiBuf[:0]
				case 'O':
					sess.escState = vtEscSS3
				case ']':
					sess.escState = vtEscString
					sess.vtStringLen = 0
				case 0x1b:
					// Stay in vtEscSeen on repeated ESC.
				case 0x7f, 0x08:
					sess.escState = vtEscNone
					if !sess.inBracketedPaste {
						sess.deleteBackwardWord()
					}
				default:
					sess.escState = vtEscNone
					// On Windows cmd.exe standalone ESC clears the active input line without
					// consuming the next character, whereas on Unix shells prior bytes remain.
					// Separating segments with '\n' ensures guard.CheckCommand inspects both.
					if len(sess.lineBuf) > 0 && b != '\r' && b != '\n' {
						sess.lineCursor = len(sess.lineBuf)
						if scanShellLexState(sess.lineBuf).escaped {
							sess.insertLineByte(' ')
						}
						sess.insertLineByte('\n')
						sess.lineEditFloor = len(sess.lineBuf)
					}
					reprocessGround = true
				}
			case vtEscCSI:
				if b >= 0x20 && b <= 0x3f {
					if len(sess.csiBuf) < maxCSIBufBytes {
						sess.csiBuf = append(sess.csiBuf, b)
					}
				} else if b >= 0x40 && b <= 0x7e {
					params := string(sess.csiBuf)
					sess.csiBuf = sess.csiBuf[:0]
					sess.escState = vtEscNone
					sess.handleCSI(params, b)
				} else if b == 0x1b {
					sess.csiBuf = sess.csiBuf[:0]
					sess.escState = vtEscSeen
				} else {
					sess.csiBuf = sess.csiBuf[:0]
					sess.escState = vtEscNone
					reprocessGround = true
				}
			case vtEscSS3:
				if b >= 0x40 && b <= 0x7e {
					sess.escState = vtEscNone
					sess.handleSS3(b)
				} else if b == 0x1b {
					sess.escState = vtEscSeen
				} else {
					sess.escState = vtEscNone
					reprocessGround = true
				}
			case vtEscString:
				if b == 0x07 {
					sess.escState = vtEscNone
				} else if b == 0x1b {
					sess.escState = vtEscStringEsc
				} else if b == '\r' || b == '\n' || b == 0x03 {
					sess.escState = vtEscNone
					reprocessGround = true
				} else {
					sess.vtStringLen++
					if sess.vtStringLen > maxVTStringBytes {
						sess.escState = vtEscNone
					}
				}
			case vtEscStringEsc:
				if b == '\\' {
					sess.escState = vtEscNone
				} else if b == '[' {
					sess.escState = vtEscCSI
					sess.csiBuf = sess.csiBuf[:0]
				} else if b == 0x1b {
					// Stay in vtEscStringEsc.
				} else {
					sess.escState = vtEscNone
					reprocessGround = true
				}
			}

			if !reprocessGround {
				forward = append(forward, b)
				continue
			}
		}

		if sess.lastWasContCR {
			sess.lastWasContCR = false
			if b == '\n' {
				forward = append(forward, b)
				continue
			}
		}

		switch b {
		case 0x1b:
			sess.escState = vtEscSeen
			sess.csiBuf = sess.csiBuf[:0]
			forward = append(forward, b)
		case '\r', '\n':
			line := strings.TrimSpace(string(sess.lineBuf))
			isContinuation := len(sess.lineBuf) > 0 && scanShellLexState(sess.lineBuf).escaped
			hadPriorBytes := sess.sentOnLine
			wasPtyBracketed := sess.ptyInBracketedPaste

			var dec guard.Decision
			hasDec := false
			if sess.overflowDecision != nil {
				dec = *sess.overflowDecision
				hasDec = true
			} else if line != "" {
				dec = guard.CheckCommand(line)
				hasDec = true
			}

			if hasDec && !dec.Allowed {
				sess.resetLine()
				sess.inBracketedPaste = false
				sess.ptyInBracketedPaste = false
				sess.escState = vtEscNone
				sess.csiBuf = sess.csiBuf[:0]
				sess.vtStringLen = 0
				if m.onOutput != nil {
					warn := fmt.Sprintf("\r\n\x1b[31m[CC-AGENT GUARD BLOCKED (%s)] %s\x1b[0m\r\n", dec.Rule, dec.Reason)
					m.onOutput(protocol.PtyOutputEvent{
						PtyID:      sess.id,
						HostID:     m.hostID,
						DataBase64: base64.StdEncoding.EncodeToString([]byte(warn)),
					})
				}
				// Only send a safe line-clear key if earlier characters of this line
				// were already delivered to the PTY in prior interactive writes.
				// Never send Ctrl+C (0x03) on Windows ConPTY as it terminates cmd.exe.
				if hadPriorBytes || wasPtyBracketed {
					cancelByte := byte(0x15) // Ctrl+U clears line in Unix shells
					if runtime.GOOS == "windows" {
						cancelByte = 0x1b // ESC clears input line in Windows cmd.exe
					}
					var cleanup []byte
					if wasPtyBracketed {
						cleanup = append(cleanup, "\x1b[201~"...)
					}
					cleanup = append(cleanup, cancelByte)
					_, _ = sess.plat.Write(cleanup)
				}
				return fmt.Errorf("command blocked by power guard: %s", dec.Rule)
			}

			if isContinuation {
				sess.lineCursor = len(sess.lineBuf)
				sess.insertLineByte('\n')
				sess.lineEditFloor = len(sess.lineBuf)
				sess.lastWasContCR = (b == '\r')
			} else {
				sess.resetLine()
			}
			forward = append(forward, b)
		case '\t':
			// Preserve Tab (0x09) as a shell token separator so "shutdown\t-h\tnow"
			// never concatenates into "shutdown-hnow" and bypasses guard.CheckCommand.
			sess.insertLineByte('\t')
			forward = append(forward, b)
		case 0x7f, 0x08: // Backspace / Ctrl+H
			sess.deleteBackwardRune()
			forward = append(forward, b)
		case 0x17: // Ctrl+W deletes previous word up to lineEditFloor
			if !sess.inBracketedPaste {
				sess.deleteBackwardWord()
			}
			forward = append(forward, b)
		case 0x0b: // Ctrl+K kills from cursor to end of active line
			if !sess.inBracketedPaste {
				sess.killToLineEnd()
			}
			forward = append(forward, b)
		case 0x04: // Ctrl+D deletes character under cursor when line is non-empty
			if !sess.inBracketedPaste && len(sess.lineBuf) > sess.lineEditFloor {
				sess.deleteForwardRune()
			}
			forward = append(forward, b)
		case 0x01: // Ctrl+A moves cursor to start of active physical line
			if !sess.inBracketedPaste {
				sess.clampCursor()
				sess.lineCursor = sess.lineEditFloor
			}
			forward = append(forward, b)
		case 0x05: // Ctrl+E moves cursor to end of line
			if !sess.inBracketedPaste {
				sess.lineCursor = len(sess.lineBuf)
			}
			forward = append(forward, b)
		case 0x02: // Ctrl+B moves cursor left one character within active physical line
			if !sess.inBracketedPaste {
				sess.clampCursor()
				sess.lineCursor = sess.lineEditFloor + prevRuneIdx(sess.lineBuf[sess.lineEditFloor:], sess.lineCursor-sess.lineEditFloor)
			}
			forward = append(forward, b)
		case 0x06: // Ctrl+F moves cursor right one character
			if !sess.inBracketedPaste {
				sess.clampCursor()
				sess.lineCursor = nextRuneIdx(sess.lineBuf, sess.lineCursor)
			}
			forward = append(forward, b)
		case 0x03: // Ctrl+C discards active line buffer
			sess.inBracketedPaste = false
			sess.resetLine()
			forward = append(forward, b)
		case 0x15: // Ctrl+U clears backward to active physical line start on Unix termios/readline (ignored by Windows cmd.exe)
			if runtime.GOOS != "windows" && !sess.inBracketedPaste {
				sess.clampCursor()
				sess.lineBuf = append(sess.lineBuf[:sess.lineEditFloor], sess.lineBuf[sess.lineCursor:]...)
				sess.lineCursor = sess.lineEditFloor
				if sess.lineEditFloor == 0 && len(sess.lineBuf) == 0 {
					sess.overflowDecision = nil
					if !sess.sentOnLine {
						sess.sentOnLine = false
					}
				}
			}
			forward = append(forward, b)
		default:
			if b >= 0x20 {
				sess.insertLineByte(b)
			}
			forward = append(forward, b)
		}
	}

	if len(forward) == 0 {
		return nil
	}
	if len(sess.lineBuf) > 0 || sess.inBracketedPaste {
		sess.sentOnLine = true
	}
	sess.ptyInBracketedPaste = sess.inBracketedPaste
	_, err := sess.plat.Write(forward)
	return err
}

func (m *Manager) Resize(ptyID string, cols, rows int) error {
	m.mu.Lock()
	sess, ok := m.sessions[ptyID]
	m.mu.Unlock()
	if !ok {
		return fmt.Errorf("pty session %s not found", ptyID)
	}
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	return sess.plat.Resize(cols, rows)
}

func (m *Manager) Close(ptyID string) error {
	m.mu.Lock()
	sess, ok := m.sessions[ptyID]
	delete(m.sessions, ptyID)
	m.mu.Unlock()
	if !ok {
		return nil
	}
	if m.inhibitor != nil {
		_ = m.inhibitor.Release()
	}
	return sess.plat.Close()
}

func (m *Manager) CloseAll() {
	m.mu.Lock()
	all := make([]*managedSession, 0, len(m.sessions))
	for id, s := range m.sessions {
		all = append(all, s)
		delete(m.sessions, id)
	}
	m.mu.Unlock()

	for _, s := range all {
		_ = s.plat.Close()
		if m.inhibitor != nil {
			_ = m.inhibitor.Release()
		}
	}
}
