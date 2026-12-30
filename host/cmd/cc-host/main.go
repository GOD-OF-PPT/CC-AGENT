package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"cc-agent/host/internal/adapters"
	"cc-agent/host/internal/adapters/antigravity"
	"cc-agent/host/internal/adapters/claude"
	"cc-agent/host/internal/adapters/codex"
	"cc-agent/host/internal/adapters/droid"
	"cc-agent/host/internal/adapters/dsh"
	"cc-agent/host/internal/channels"
	"cc-agent/host/internal/config"
	"cc-agent/host/internal/github"
	"cc-agent/host/internal/gitops"
	"cc-agent/host/internal/guard"
	"cc-agent/host/internal/policy"
	"cc-agent/host/internal/power"
	"cc-agent/host/internal/protocol"
	hostpty "cc-agent/host/internal/pty"
	"cc-agent/host/internal/redact"
	"cc-agent/host/internal/scanner"
	"cc-agent/host/internal/service"
	"cc-agent/host/internal/sysinfo"
	"cc-agent/host/internal/transport"
)

const HostVersion = "0.4.40"

var HostCapabilities = []string{
	"models.catalog",
	"external.read",
	"external.read_range",
	"external.scan_meta",
	"session.live_settings",
	"head_tail_read",
	"command.output.stream",
	"harness.capabilities",
	"git.search_files",
	"skills.catalog",
	"session.steer",
	"session.steer.native_only",
	"git.checkpoints",
	"worktree.config",
	"git.branches",
	"tool.structured",
	"quota.codex_meta",
	"session.release_lock",
	"channels.custom",
	"channels.bridge",
	"channels.probe",
	"channels.factory_subscription",
	"mcp.inject",
	"host.stop",
	"capabilities.inspect",
	"git.workspace.snapshot",
	"git.worktree.push_deploy",
	"git.worktree.verify",
	"learning.write",
	"learning.write_global",
}

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(1)
	}

	var err error
	switch os.Args[1] {
	case "version", "--version":
		fmt.Printf("cc-host %s (protocol %s, %s/%s)\n", HostVersion, protocol.ProtocolVersion, runtime.GOOS, runtime.GOARCH)
		return
	case "pair":
		err = cmdPair(os.Args[2:])
	case "run":
		err = cmdRun(os.Args[2:])
	case "start":
		err = cmdService(append([]string{"start"}, os.Args[2:]...))
	case "stop":
		err = cmdService(append([]string{"stop"}, os.Args[2:]...))
	case "service":
		err = cmdService(os.Args[2:])
	case "doctor":
		err = cmdDoctor(os.Args[2:])
	case "mcp-stdio":
		err = cmdMcpStdio(os.Args[2:])
	default:
		printUsage()
		os.Exit(1)
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "[cc-host] error: %v\n", err)
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Printf("cc-host %s (protocol %s)\n", HostVersion, protocol.ProtocolVersion)
	fmt.Println("Usage:")
	fmt.Println("  cc-host pair --cloud <url> --code <code> [--name <name>] [--config <path>]")
	fmt.Println("  cc-host run [--config <path>]")
	fmt.Println("  cc-host start | stop")
	fmt.Println("  cc-host service <install|uninstall|start|stop|status> [--config <path>] [--user .\\<User>]")
	fmt.Println("  cc-host doctor [--config <path>]")
	fmt.Println("  cc-host mcp-stdio [--cloud <url>] [--token <deviceToken>] [--config <path>]")
	fmt.Println("  cc-host version")
}

func cmdPair(args []string) error {
	fs := flag.NewFlagSet("pair", flag.ContinueOnError)
	cloudURL := fs.String("cloud", "", "Cloud server URL (e.g. https://cc.example.com)")
	code := fs.String("code", "", "One-time pairing code generated in Cloud Settings")
	name := fs.String("name", "", "Friendly host name (defaults to hostname)")
	cloneRoot := fs.String("clone-root", "", "Default repository clone root")
	cfgPath := fs.String("config", config.DefaultPath(), "Path to host.json config file")
	if err := fs.Parse(args); err != nil {
		return err
	}

	if strings.TrimSpace(*cloudURL) == "" || strings.TrimSpace(*code) == "" {
		return errors.New("--cloud and --code are required")
	}

	hostName := strings.TrimSpace(*name)
	if hostName == "" {
		if hn, err := os.Hostname(); err == nil && hn != "" {
			hostName = hn
		} else {
			hostName = runtime.GOOS + "-host"
		}
	}

	root := strings.TrimSpace(*cloneRoot)
	if root == "" {
		root = config.DefaultCloneRootForOS()
	}

	clis := sysinfo.ProbeCLIs()
	reqBody := map[string]any{
		"code":      strings.TrimSpace(*code),
		"name":      hostName,
		"os":        runtime.GOOS,
		"arch":      runtime.GOARCH,
		"version":   HostVersion,
		"cloneRoot": root,
		"clis":      clis,
	}
	encoded, err := json.Marshal(reqBody)
	if err != nil {
		return err
	}

	endpoint := strings.TrimRight(strings.TrimSpace(*cloudURL), "/") + "/api/hosts/pair"
	httpClient := &http.Client{Timeout: 15 * time.Second}
	resp, err := httpClient.Post(endpoint, "application/json", bytes.NewReader(encoded))
	if err != nil {
		return fmt.Errorf("pairing request failed: %w", err)
	}
	defer resp.Body.Close()

	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		return fmt.Errorf("pairing rejected (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(bodyBytes)))
	}

	var pairResp struct {
		HostID      string `json:"hostId"`
		DeviceToken string `json:"deviceToken"`
		Name        string `json:"name"`
	}
	if err := json.Unmarshal(bodyBytes, &pairResp); err != nil {
		return fmt.Errorf("decode pairing response: %w", err)
	}
	if pairResp.HostID == "" || pairResp.DeviceToken == "" {
		return errors.New("pairing response missing hostId or deviceToken")
	}

	cfg := &config.HostConfig{
		HostID:           pairResp.HostID,
		Name:             pairResp.Name,
		CloudURL:         strings.TrimRight(strings.TrimSpace(*cloudURL), "/"),
		DeviceToken:      pairResp.DeviceToken,
		DefaultCloneRoot: root,
		HeartbeatSec:     15,
	}
	if err := config.Save(*cfgPath, cfg); err != nil {
		return fmt.Errorf("save host config: %w", err)
	}

	fmt.Printf("[cc-host] paired successfully! hostId=%s name=%s config=%s\n", cfg.HostID, cfg.Name, *cfgPath)
	return nil
}

func cmdRun(args []string) error {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	cfgPath := fs.String("config", config.DefaultPath(), "Path to host.json config file")
	if err := fs.Parse(args); err != nil {
		return err
	}

	cfg, err := config.Load(*cfgPath)
	if err != nil {
		return err
	}

	absCfgPath := strings.TrimSpace(*cfgPath)
	if abs, absErr := filepath.Abs(absCfgPath); absErr == nil {
		absCfgPath = abs
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	return service.RunMaybeAsService(ctx, func(runCtx context.Context) error {
		return runAgentLoop(runCtx, cfg, absCfgPath)
	})
}

func runAgentLoop(ctx context.Context, cfg *config.HostConfig, cfgPath string) error {
	loopCtx, cancelLoop := context.WithCancel(ctx)
	defer cancelLoop()

	if strings.TrimSpace(cfg.DeviceToken) != "" {
		unregToken := redact.RegisterDynamicSecret(cfg.DeviceToken)
		defer unregToken()
	}

	inhibitor := power.NewInhibitor(10 * time.Minute)
	defer func() { _ = inhibitor.ForceRelease() }()

	cachedCLIs := sysinfo.ProbeCLIs()

	ka := transport.DefaultKeepaliveConfig()
	if msStr := strings.TrimSpace(os.Getenv("CC_HOST_BASE_BACKOFF_MS")); msStr != "" {
		if ms, err := strconv.Atoi(msStr); err == nil && ms > 0 {
			ka.BaseBackoff = time.Duration(ms) * time.Millisecond
			ka.MaxBackoff = time.Duration(ms*8) * time.Millisecond
		}
	}

	hbEvery := time.Duration(cfg.HeartbeatSec) * time.Second
	if msStr := strings.TrimSpace(os.Getenv("CC_HOST_HEARTBEAT_MS")); msStr != "" {
		if ms, err := strconv.Atoi(msStr); err == nil && ms > 0 {
			hbEvery = time.Duration(ms) * time.Millisecond
		}
	}

	var client *transport.Client
	var ptyMgr *hostpty.Manager
	var adapterMgr *adapters.Manager
	externalReadSem := make(chan struct{}, 3)
	sendEvent := func(sessionID, taskID string, eventType protocol.UnifiedEventType, payload any) {
		if _, err := client.SendEvent(loopCtx, sessionID, taskID, eventType, payload); err != nil && !errors.Is(err, context.Canceled) {
			fmt.Fprintf(os.Stderr, "[cc-host] failed to enqueue %s event: %s\n", eventType, redact.String(err.Error()))
		}
	}

	adapterMgr = adapters.NewManager(
		inhibitor,
		func(sessionID, taskID string, eventType protocol.UnifiedEventType, payload any) {
			if client != nil {
				sendEvent(sessionID, taskID, eventType, payload)
			}
		},
		func(item protocol.QuotaSnapshotItem) {
			if client == nil {
				return
			}
			raw, _ := json.Marshal(map[string]any{"items": []protocol.QuotaSnapshotItem{item}})
			_ = client.SendFrame(protocol.WSFrame{
				Type:    protocol.WSFrameTypeQuotaReport,
				TS:      time.Now().UTC().Format(time.RFC3339Nano),
				Payload: raw,
			})
		},
	)
	adapterMgr.SetPolicyEvaluator(policy.Evaluate)
	if exePath, exeErr := os.Executable(); exeErr == nil && strings.TrimSpace(exePath) != "" {
		adapterMgr.SetMCPBridgeConfig(adapters.MCPBridgeConfig{
			HostBinary:  exePath,
			CloudURL:    cfg.CloudURL,
			DeviceToken: cfg.DeviceToken,
			ConfigPath:  cfgPath,
		})
	}
	adapterMgr.SetCommandOutputEmitter(func(delta protocol.CommandOutputDeltaPayload) {
		if client == nil {
			return
		}
		delta.HostID = cfg.HostID
		raw, err := json.Marshal(delta)
		if err != nil {
			return
		}
		_ = client.SendFrame(protocol.WSFrame{
			Type:    protocol.WSFrameTypeCommandOutputDelta,
			TS:      time.Now().UTC().Format(time.RFC3339Nano),
			Payload: raw,
		})
	})
	adapterMgr.Register(codex.New())
	adapterMgr.Register(claude.New())
	adapterMgr.Register(droid.New())
	adapterMgr.Register(antigravity.New())
	adapterMgr.Register(dsh.New())
	defer adapterMgr.CloseAll()

	ptyMgr = hostpty.NewManager(cfg.HostID, inhibitor, func(ev protocol.PtyOutputEvent) {
		if client == nil {
			return
		}
		raw, err := json.Marshal(ev)
		if err != nil {
			return
		}
		_ = client.SendFrame(protocol.WSFrame{
			Type:    protocol.WSFrameTypePtyOutput,
			TS:      time.Now().UTC().Format(time.RFC3339Nano),
			Payload: raw,
		})
	})
	defer ptyMgr.CloseAll()

	client = transport.NewClient(transport.ClientOptions{
		Config:         cfg,
		HostVersion:    HostVersion,
		Capabilities:   HostCapabilities,
		Keepalive:      &ka,
		HeartbeatEvery: hbEvery,
		MetricsProvider: func() (protocol.HostMetrics, []protocol.CLIProbeInfo) {
			return sysinfo.CollectMetrics(cfg.DefaultCloneRoot, adapterMgr.ActiveCount(), ptyMgr.ActiveCount(), inhibitor.Active()), cachedCLIs
		},
		OnConnected: func() {
			go func() {
				pollDir := cfg.DefaultCloneRoot
				if st, err := os.Stat(pollDir); err != nil || !st.IsDir() {
					pollDir = ""
				}
				catalogs := adapterMgr.ListAllModels(loopCtx, pollDir, "", false)
				if loopCtx.Err() != nil {
					return
				}
				raw, _ := json.Marshal(protocol.ModelsReportPayload{
					HostID:   cfg.HostID,
					Catalogs: catalogs,
				})
				_ = client.SendFrame(protocol.WSFrame{
					Type:    protocol.WSFrameTypeModelsReport,
					TS:      time.Now().UTC().Format(time.RFC3339Nano),
					Payload: raw,
				})

				// Also publish global local SKILL.md catalog on connect
				skills := scanner.ScanSkills("", "")
				if loopCtx.Err() == nil && len(skills) > 0 {
					sRaw, _ := json.Marshal(protocol.SkillsReportPayload{
						HostID: cfg.HostID,
						Items:  skills,
					})
					_ = client.SendFrame(protocol.WSFrame{
						Type:    protocol.WSFrameTypeSkillsReport,
						TS:      time.Now().UTC().Format(time.RFC3339Nano),
						Payload: sRaw,
					})
				}
			}()
		},
		OnCommand: func(cmdCtx context.Context, frame protocol.WSFrame) {
			_ = cmdCtx
			switch frame.Type {
			case protocol.WSFrameTypePtyOpen:
				var cmd protocol.PtyOpenCommand
				if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
					return
				}
				if err := ptyMgr.Open(hostpty.OpenOptions{
					PtyID: cmd.PtyID,
					Cwd:   cmd.Cwd,
					Shell: cmd.Shell,
					Cols:  int(cmd.Cols),
					Rows:  int(cmd.Rows),
				}); err != nil {
					raw, _ := json.Marshal(protocol.PtyOutputEvent{
						PtyID:  cmd.PtyID,
						HostID: cfg.HostID,
						Closed: true,
						Error:  err.Error(),
					})
					_ = client.SendFrame(protocol.WSFrame{
						Type:    protocol.WSFrameTypePtyOutput,
						TS:      time.Now().UTC().Format(time.RFC3339Nano),
						Payload: raw,
					})
				}
			case protocol.WSFrameTypePtyInput:
				var cmd protocol.PtyInputCommand
				if err := json.Unmarshal(frame.Payload, &cmd); err == nil {
					_ = ptyMgr.WriteBase64(cmd.PtyID, cmd.DataBase64)
				}
			case protocol.WSFrameTypePtyResize:
				var cmd protocol.PtyResizeCommand
				if err := json.Unmarshal(frame.Payload, &cmd); err == nil {
					_ = ptyMgr.Resize(cmd.PtyID, int(cmd.Cols), int(cmd.Rows))
				}
			case protocol.WSFrameTypePtyClose:
				var cmd protocol.PtyCloseCommand
				if err := json.Unmarshal(frame.Payload, &cmd); err == nil {
					_ = ptyMgr.Close(cmd.PtyID)
				}
			case protocol.WSFrameTypeGitWorktreeFiles,
				protocol.WSFrameTypeGitWorktreeSearchFiles,
				protocol.WSFrameTypeGitWorktreeReadFile,
				protocol.WSFrameTypeGitArtifactRead:
				go handleGitCommand(client, cfg.HostID, frame)
			case protocol.WSFrameTypeGitWorktreeCreate,
				protocol.WSFrameTypeGitWorktreeDiff,
				protocol.WSFrameTypeGitWorktreeFinish,
				protocol.WSFrameTypeGitWorktreeVerify,
				protocol.WSFrameTypeGitWriteHandoff,
				protocol.WSFrameTypeGitArtifactWrite,
				protocol.WSFrameTypeGitAgentsMdPreviewSync,
				protocol.WSFrameTypeGitAgentsMdApplySync,
				protocol.WSFrameTypeGitLearningWrite,
				protocol.WSFrameTypeGitCheckpointCapture,
				protocol.WSFrameTypeGitCheckpointDiff,
				protocol.WSFrameTypeGitCheckpointRewind,
				protocol.WSFrameTypeGitWorktreeInspectConfig,
				protocol.WSFrameTypeGitWorktreeApproveSetup,
				protocol.WSFrameTypeGitBranchesList,
				protocol.WSFrameTypeGitWorkspaceSnapshot:
				handleGitCommand(client, cfg.HostID, frame)
			case protocol.WSFrameTypeSessionStart,
				protocol.WSFrameTypeSessionSend,
				protocol.WSFrameTypeSessionSteer,
				protocol.WSFrameTypeSessionInterrupt,
				protocol.WSFrameTypeSessionClose,
				protocol.WSFrameTypeSessionApprove,
				protocol.WSFrameTypeSessionSetModel,
				protocol.WSFrameTypeSessionSetPermission:
				handleSessionCommand(client, adapterMgr, frame)
			case protocol.WSFrameTypeSkillsPoll:
				go func() {
					var cmd protocol.SkillsPollCommand
					_ = json.Unmarshal(frame.Payload, &cmd)
					items := scanner.ScanSkills(cmd.RepoPath, cmd.Harness)
					raw, _ := json.Marshal(protocol.SkillsReportPayload{
						HostID:   cfg.HostID,
						RepoPath: cmd.RepoPath,
						Items:    items,
					})
					_ = client.SendFrame(protocol.WSFrame{
						Type:    protocol.WSFrameTypeSkillsReport,
						ID:      frame.ID,
						TS:      time.Now().UTC().Format(time.RFC3339Nano),
						Payload: raw,
					})
				}()
			case protocol.WSFrameTypeCapabilitiesInspect:
				go func() {
					var cmd protocol.CapabilitiesInspectCommand
					_ = json.Unmarshal(frame.Payload, &cmd)
					report := scanner.InspectCapabilities(cmd.WorktreePath)
					report.HostID = cfg.HostID
					raw, _ := json.Marshal(report)
					_ = client.SendFrame(protocol.WSFrame{
						Type:    protocol.WSFrameTypeCapabilitiesReport,
						ID:      frame.ID,
						TS:      time.Now().UTC().Format(time.RFC3339Nano),
						Payload: raw,
					})
				}()
			case protocol.WSFrameTypeModelsPoll:
				go func() {
					var cmd protocol.ModelsPollCommand
					_ = json.Unmarshal(frame.Payload, &cmd)
					pollDir := cfg.DefaultCloneRoot
					if st, err := os.Stat(pollDir); err != nil || !st.IsDir() {
						pollDir = ""
					}
					catalogs := adapterMgr.ListAllModels(cmdCtx, pollDir, cmd.Harness, cmd.Force)
					if cmdCtx.Err() != nil {
						return
					}
					raw, _ := json.Marshal(protocol.ModelsReportPayload{
						HostID:   cfg.HostID,
						Catalogs: catalogs,
					})
					_ = client.SendFrame(protocol.WSFrame{
						Type:    protocol.WSFrameTypeModelsReport,
						ID:      frame.ID,
						TS:      time.Now().UTC().Format(time.RFC3339Nano),
						Payload: raw,
					})
				}()
			case protocol.WSFrameTypeChannelProbe:
				go func() {
					var cmd protocol.ChannelProbeCommand
					var report protocol.ChannelProbeReportPayload
					if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
						report = protocol.ChannelProbeReportPayload{
							Ok:               false,
							LatencyMs:        0,
							DiscoveredModels: []protocol.ModelCatalogEntry{},
							Error:            err.Error(),
						}
					} else {
						report = channels.Probe(cmdCtx, cmd)
						if cmdCtx.Err() != nil {
							return
						}
					}
					data, _ := json.Marshal(report)
					raw, _ := json.Marshal(protocol.GitResponsePayload{Ok: true, Data: data})
					_ = client.SendFrame(protocol.WSFrame{
						Type:    protocol.WSFrameTypeChannelProbeReport,
						ID:      frame.ID,
						TS:      time.Now().UTC().Format(time.RFC3339Nano),
						Payload: raw,
					})
				}()
			case protocol.WSFrameTypeQuotaPoll:
				go func() {
					pollDir := cfg.DefaultCloneRoot
					if st, err := os.Stat(pollDir); err != nil || !st.IsDir() {
						pollDir = ""
					}
					items := adapterMgr.PollAllQuotas(cmdCtx, pollDir)
					raw, _ := json.Marshal(map[string]any{"items": items})
					_ = client.SendFrame(protocol.WSFrame{
						Type:    protocol.WSFrameTypeQuotaReport,
						TS:      time.Now().UTC().Format(time.RFC3339Nano),
						Payload: raw,
					})
				}()
			case protocol.WSFrameTypeExternalScan:
				go func() {
					var cmd protocol.ExternalScanCommand
					if len(frame.Payload) > 0 {
						_ = json.Unmarshal(frame.Payload, &cmd)
					}
					items, fp, unchanged := scanner.ScanAllWithFingerprint(cmd.IfNoneMatch)
					var payload map[string]any
					if unchanged {
						payload = map[string]any{
							"unchanged":   true,
							"fingerprint": fp,
						}
					} else {
						payload = map[string]any{
							"items":       items,
							"fingerprint": fp,
						}
					}
					raw, _ := json.Marshal(payload)
					_ = client.SendFrame(protocol.WSFrame{
						Type:    protocol.WSFrameTypeExternalReport,
						ID:      frame.ID,
						TS:      time.Now().UTC().Format(time.RFC3339Nano),
						Payload: raw,
					})
				}()
			case protocol.WSFrameTypeExternalCheckLock:
				go func() {
					var cmd protocol.ExternalCheckLockCommand
					if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
						raw, _ := json.Marshal(protocol.GitResponsePayload{Ok: false, Error: err.Error()})
						_ = client.SendFrame(protocol.WSFrame{
							Type:    protocol.WSFrameTypeExternalReport,
							ID:      frame.ID,
							TS:      time.Now().UTC().Format(time.RFC3339Nano),
							Payload: raw,
						})
						return
					}
					st := scanner.CheckActiveLock(cmd.Harness, cmd.ExternalId)
					data, _ := json.Marshal(st)
					raw, _ := json.Marshal(protocol.GitResponsePayload{Ok: true, Data: data})
					_ = client.SendFrame(protocol.WSFrame{
						Type:    protocol.WSFrameTypeExternalReport,
						ID:      frame.ID,
						TS:      time.Now().UTC().Format(time.RFC3339Nano),
						Payload: raw,
					})
				}()
			case protocol.WSFrameTypeExternalRead:
				go func() {
					select {
					case externalReadSem <- struct{}{}:
						defer func() { <-externalReadSem }()
					case <-cmdCtx.Done():
						return
					}
					var cmd protocol.ExternalReadCommand
					if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
						raw, _ := json.Marshal(protocol.GitResponsePayload{Ok: false, Error: err.Error()})
						_ = client.SendFrame(protocol.WSFrame{
							Type:    protocol.WSFrameTypeExternalReport,
							ID:      frame.ID,
							TS:      time.Now().UTC().Format(time.RFC3339Nano),
							Payload: raw,
						})
						return
					}
					res, err := scanner.ReadTranscript(cmd)
					if err != nil {
						raw, _ := json.Marshal(protocol.GitResponsePayload{Ok: false, Error: err.Error()})
						_ = client.SendFrame(protocol.WSFrame{
							Type:    protocol.WSFrameTypeExternalReport,
							ID:      frame.ID,
							TS:      time.Now().UTC().Format(time.RFC3339Nano),
							Payload: raw,
						})
						return
					}
					data, _ := json.Marshal(res)
					raw, _ := json.Marshal(protocol.GitResponsePayload{Ok: true, Data: data})
					_ = client.SendFrame(protocol.WSFrame{
						Type:    protocol.WSFrameTypeExternalReport,
						ID:      frame.ID,
						TS:      time.Now().UTC().Format(time.RFC3339Nano),
						Payload: raw,
					})
				}()
			case protocol.WSFrameTypeHostStop:
				raw, _ := json.Marshal(protocol.GitResponsePayload{Ok: true})
				_ = client.SendFrame(protocol.WSFrame{
					Type:    protocol.WSFrameTypeHostStopResponse,
					ID:      frame.ID,
					TS:      time.Now().UTC().Format(time.RFC3339Nano),
					Payload: raw,
				})
				fmt.Println("[cc-host] received explicit host.stop command from Cloud; shutting down cleanly.")
				go func() {
					time.Sleep(150 * time.Millisecond)
					adapterMgr.CloseAll()
					ptyMgr.CloseAll()
					_ = inhibitor.ForceRelease()
					service.RequestStopFromDaemon(cfgPath)
					cancelLoop()
				}()
			case protocol.WSFrameTypeGhReposList,
				protocol.WSFrameTypeGhRepoClone,
				protocol.WSFrameTypeGhPrCreate,
				protocol.WSFrameTypeGhIssuesList,
				protocol.WSFrameTypeGhPrsList,
				protocol.WSFrameTypeGhPrComments:
				handleGithubCommand(cmdCtx, client, cfg, frame)
			}
		},
	})

	// Emit startup status event into replay buffer (verified end-to-end via seq/ack_seq)
	sendEvent("", "", protocol.UnifiedEventTypeStatus, map[string]any{
		"event":   "host_started",
		"version": HostVersion,
		"os":      runtime.GOOS,
		"arch":    runtime.GOARCH,
	})

	// Optional deterministic periodic event emission for E2E reconnect/replay tests
	if msStr := strings.TrimSpace(os.Getenv("CC_HOST_EMIT_INTERVAL_MS")); msStr != "" {
		if ms, err := strconv.Atoi(msStr); err == nil && ms >= 50 {
			go func() {
				ticker := time.NewTicker(time.Duration(ms) * time.Millisecond)
				defer ticker.Stop()
				n := 0
				for {
					select {
					case <-loopCtx.Done():
						return
					case <-ticker.C:
						n++
						sendEvent("", "", protocol.UnifiedEventTypeStatus, map[string]any{
							"event": "test_tick",
							"tick":  n,
						})
					}
				}
			}()
		}
	}

	fmt.Printf("[cc-host] starting outbound WSS loop hostId=%s cloud=%s\n", cfg.HostID, cfg.CloudURL)
	err := client.Run(loopCtx)
	cancelLoop()
	if errors.Is(err, transport.ErrTokenRevoked) {
		fmt.Fprintln(os.Stderr, "[cc-host] device token revoked; exiting cleanly.")
		return err
	}
	if errors.Is(err, transport.ErrHostStopped) {
		fmt.Println("[cc-host] host stopped explicitly; exiting cleanly.")
		service.RequestStopFromDaemon(cfgPath)
		return nil
	}
	if errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}

func handleGitCommand(client *transport.Client, hostID string, frame protocol.WSFrame) {
	sendResp := func(ok bool, data any, err error) {
		resp := protocol.GitResponsePayload{Ok: ok}
		if err != nil {
			resp.Error = err.Error()
		}
		if data != nil {
			if raw, merr := json.Marshal(data); merr == nil {
				resp.Data = raw
			}
		}
		rawPayload, _ := json.Marshal(resp)
		_ = client.SendFrame(protocol.WSFrame{
			Type:    protocol.WSFrameTypeGitResponse,
			ID:      frame.ID,
			TS:      time.Now().UTC().Format(time.RFC3339Nano),
			Payload: rawPayload,
		})
	}

	switch frame.Type {
	case protocol.WSFrameTypeGitWorktreeCreate:
		var cmd protocol.WorktreeCreateCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.CreateWorktreeWithOptions(gitops.CreateWorktreeOptions{
			RepoPath:         cmd.RepoPath,
			TaskID:           cmd.TaskID,
			BaseBranch:       cmd.BaseBranch,
			Mode:             string(cmd.Mode),
			ApproveSetupHash: cmd.ApproveSetupHash,
			SkipSetupScript:  cmd.SkipSetupScript,
			SyncRemote:       cmd.SyncRemote,
		}, func(ev protocol.WorktreeSetupProgressEvent) {
			ev.HostID = hostID
			rawEv, merr := json.Marshal(ev)
			if merr == nil {
				_ = client.SendFrame(protocol.WSFrame{
					Type:    protocol.WSFrameTypeWorktreeSetupProgress,
					TS:      time.Now().UTC().Format(time.RFC3339Nano),
					Payload: rawEv,
				})
			}
		})
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitWorktreeDiff:
		var cmd protocol.WorktreeDiffCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.ComputeDiff(cmd.WorktreePath, cmd.BaseBranch)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitWorktreeFiles:
		var cmd protocol.WorktreeFilesCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.ListFiles(cmd.WorktreePath, cmd.SubPath)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitWorktreeSearchFiles:
		var cmd protocol.WorktreeSearchFilesCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.SearchFiles(cmd.WorktreePath, cmd.Query, int(cmd.Limit))
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitWorktreeReadFile:
		var cmd protocol.WorktreeReadFileCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.ReadFile(cmd.WorktreePath, cmd.RelPath)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitWorktreeFinish:
		var cmd protocol.WorktreeFinishCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.FinishWorktreeWithOptions(gitops.FinishWorktreeOptions{
			RepoPath:      cmd.RepoPath,
			WorktreePath:  cmd.WorktreePath,
			BranchName:    cmd.BranchName,
			BaseBranch:    cmd.BaseBranch,
			Action:        cmd.Action,
			CommitMessage: cmd.CommitMessage,
			Push:          cmd.Push,
			DeployCommand: cmd.DeployCommand,
		})
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitWorktreeVerify:
		go func() {
			var cmd protocol.WorktreeVerifyCommand
			if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
				sendResp(false, nil, err)
				return
			}
			res, err := gitops.VerifyWorktreeCommand(cmd.WorktreePath, cmd.Command, cmd.SafeCommands, int(cmd.TimeoutSeconds))
			sendResp(err == nil, res, err)
		}()

	case protocol.WSFrameTypeGitWriteHandoff:
		var cmd protocol.WriteHandoffCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		filePath, tempPath, err := gitops.WriteHandoffPortable(cmd.WorktreePath, cmd.TaskID, cmd.Content)
		resp := map[string]string{"path": filePath}
		if tempPath != "" {
			resp["tempPath"] = tempPath
		}
		sendResp(err == nil, resp, err)

	case protocol.WSFrameTypeGitArtifactRead:
		var cmd protocol.ArtifactReadCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.ReadTaskArtifact(cmd.WorktreePath, cmd.RelPath, cmd.AsBase64)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitArtifactWrite:
		var cmd protocol.ArtifactWriteCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.WriteTaskArtifact(cmd.WorktreePath, cmd.RelPath, cmd.Content, cmd.IsBase64)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitAgentsMdPreviewSync:
		var cmd protocol.AgentsMdSyncCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.SyncAgentsMd(cmd.RepoPath, cmd.TargetFiles, false)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitAgentsMdApplySync:
		var cmd protocol.AgentsMdSyncCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.SyncAgentsMd(cmd.RepoPath, cmd.TargetFiles, true)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitLearningWrite:
		var cmd protocol.GitLearningWriteCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		var (
			res *gitops.LearningWriteResult
			err error
		)
		if strings.EqualFold(strings.TrimSpace(cmd.Scope), "global") {
			if cmd.Delete {
				res, err = gitops.DeleteGlobalLearningFile("", cmd.RelPath)
			} else {
				res, err = gitops.WriteGlobalLearningFile("", cmd.RelPath, cmd.Content)
			}
		} else {
			res, err = gitops.WriteLearningFile(cmd.RepoPath, cmd.RelPath, cmd.Content, cmd.SyncRuleTargets)
		}
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitCheckpointCapture:
		var cmd protocol.GitCheckpointCaptureCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.CaptureCheckpoint(cmd.WorktreePath, cmd.TaskID, cmd.TurnSeq, cmd.Label)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitCheckpointDiff:
		var cmd protocol.GitCheckpointDiffCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.DiffCheckpoint(cmd.WorktreePath, cmd.FromRef, cmd.ToRef)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitCheckpointRewind:
		var cmd protocol.GitCheckpointRewindCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.RewindCheckpoint(cmd.WorktreePath, cmd.TargetRef)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitWorktreeInspectConfig:
		var cmd protocol.WorktreeInspectConfigCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.InspectWorktreeConfig(cmd.RepoPath)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitWorktreeApproveSetup:
		var cmd protocol.WorktreeApproveSetupCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.ApproveWorktreeSetup(cmd.RepoPath, cmd.SetupHash)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitBranchesList:
		var cmd protocol.GitBranchesListCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.ListBranches(cmd.RepoPath, int(cmd.Limit))
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGitWorkspaceSnapshot:
		var cmd protocol.WorkspaceSnapshotCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := gitops.CaptureWorkspaceSnapshot(cmd.WorktreePath)
		sendResp(err == nil, res, err)
	}
}

func handleSessionCommand(client *transport.Client, mgr *adapters.Manager, frame protocol.WSFrame) {
	sendResp := func(ok bool, data any, err error) {
		if frame.ID == "" {
			return
		}
		resp := protocol.GitResponsePayload{Ok: ok}
		if err != nil {
			resp.Error = err.Error()
		}
		if data != nil {
			if raw, merr := json.Marshal(data); merr == nil {
				resp.Data = raw
			}
		}
		rawPayload, _ := json.Marshal(resp)
		_ = client.SendFrame(protocol.WSFrame{
			Type:    protocol.WSFrameTypeSessionResponse,
			ID:      frame.ID,
			TS:      time.Now().UTC().Format(time.RFC3339Nano),
			Payload: rawPayload,
		})
	}

	switch frame.Type {
	case protocol.WSFrameTypeSessionStart:
		var cmd protocol.SessionStartCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		data, err := mgr.StartSession(cmd)
		sendResp(err == nil, data, err)

	case protocol.WSFrameTypeSessionSend:
		var cmd protocol.SessionSendCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		err := mgr.Send(cmd)
		sendResp(err == nil, map[string]any{"sent": true}, err)

	case protocol.WSFrameTypeSessionSteer:
		var cmd protocol.SessionSteerCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		err := mgr.Steer(cmd)
		if cmd.NativeOnly && err != nil {
			outcome := "rejected"
			if errors.Is(err, adapters.ErrNativeSteerUnconfirmed) {
				outcome = "unconfirmed"
			}
			// An adapter may lose its acknowledgement even after the Host received the RPC.
			sendResp(true, map[string]any{"steered": false, "outcome": outcome}, nil)
			return
		}
		sendResp(err == nil, map[string]any{"steered": true}, err)

	case protocol.WSFrameTypeSessionInterrupt:
		var cmd protocol.SessionInterruptCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		err := mgr.Interrupt(cmd)
		sendResp(err == nil, map[string]any{"interrupted": true}, err)

	case protocol.WSFrameTypeSessionClose:
		go func() {
			var cmd protocol.SessionCloseCommand
			if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
				sendResp(false, nil, err)
				return
			}
			data, err := mgr.CloseSessionByCommand(cmd)
			sendResp(err == nil, data, err)
		}()

	case protocol.WSFrameTypeSessionApprove:
		var cmd protocol.ApprovalDecisionCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		if err := mgr.ResolveApproval(cmd); err != nil {
			// Never attach resolved:true alongside ok:false when the decision was not accepted.
			sendResp(false, nil, err)
			return
		}
		sendResp(true, map[string]any{"resolved": true}, nil)

	case protocol.WSFrameTypeSessionSetModel:
		var cmd protocol.SessionSetModelCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		err := mgr.SetModel(cmd)
		sendResp(err == nil, map[string]any{"updated": true, "model": cmd.Model, "effort": cmd.Effort}, err)

	case protocol.WSFrameTypeSessionSetPermission:
		var cmd protocol.SessionSetPermissionCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		err := mgr.SetPermission(cmd)
		sendResp(err == nil, map[string]any{"updated": true, "permissionLevel": cmd.PermissionLevel}, err)
	}
}

func handleGithubCommand(ctx context.Context, client *transport.Client, cfg *config.HostConfig, frame protocol.WSFrame) {
	sendResp := func(ok bool, data any, err error) {
		resp := protocol.GitResponsePayload{Ok: ok}
		if err != nil {
			resp.Error = err.Error()
		}
		if data != nil {
			if raw, merr := json.Marshal(data); merr == nil {
				resp.Data = raw
			}
		}
		rawPayload, _ := json.Marshal(resp)
		_ = client.SendFrame(protocol.WSFrame{
			Type:    protocol.WSFrameTypeGhResponse,
			ID:      frame.ID,
			TS:      time.Now().UTC().Format(time.RFC3339Nano),
			Payload: rawPayload,
		})
	}

	switch frame.Type {
	case protocol.WSFrameTypeGhReposList:
		var cmd protocol.GhReposListCommand
		_ = json.Unmarshal(frame.Payload, &cmd)
		items, err := github.ListRepos(ctx, cmd.Limit)
		sendResp(err == nil, map[string]any{"items": items}, err)

	case protocol.WSFrameTypeGhRepoClone:
		var cmd protocol.GhRepoCloneCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := github.CloneRepo(ctx, cmd, cfg.DefaultCloneRoot)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGhPrCreate:
		var cmd protocol.GhPrCreateCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := github.CreatePR(ctx, cmd)
		sendResp(err == nil, res, err)

	case protocol.WSFrameTypeGhIssuesList:
		var cmd protocol.GhIssuesListCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		items, err := github.ListIssues(ctx, cmd)
		sendResp(err == nil, map[string]any{"items": items}, err)

	case protocol.WSFrameTypeGhPrsList:
		var cmd protocol.GhPrsListCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		items, err := github.ListPRs(ctx, cmd)
		sendResp(err == nil, map[string]any{"items": items}, err)

	case protocol.WSFrameTypeGhPrComments:
		var cmd protocol.GhPrCommentsCommand
		if err := json.Unmarshal(frame.Payload, &cmd); err != nil {
			sendResp(false, nil, err)
			return
		}
		res, err := github.ListPRComments(ctx, cmd)
		sendResp(err == nil, res, err)
	}
}

func cmdService(args []string) error {
	if len(args) < 1 {
		return errors.New("usage: cc-host service <install|uninstall|start|stop|status>")
	}
	sub := args[0]
	fs := flag.NewFlagSet("service", flag.ContinueOnError)
	cfgPath := fs.String("config", config.DefaultPath(), "Path to host.json config file")
	username := fs.String("user", "", "Windows service Log On As user (e.g. .\\User)")
	password := fs.String("password", "", "Windows service account password")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}

	exePath, err := os.Executable()
	if err != nil {
		return err
	}

	switch sub {
	case "install":
		if err := service.Install(service.InstallOptions{
			BinaryPath: exePath,
			ConfigPath: *cfgPath,
			Username:   *username,
			Password:   *password,
		}); err != nil {
			return err
		}
		fmt.Println("[cc-host] service installed successfully.")
		return nil
	case "uninstall":
		if err := service.Uninstall(); err != nil {
			return err
		}
		fmt.Println("[cc-host] service uninstalled successfully.")
		return nil
	case "start":
		if err := service.Start(); err != nil {
			return err
		}
		fmt.Println("[cc-host] service started.")
		return nil
	case "stop":
		if err := service.Stop(); err != nil {
			return err
		}
		fmt.Println("[cc-host] service stopped.")
		return nil
	case "status":
		st, err := service.Status()
		if err != nil {
			return err
		}
		fmt.Printf("installed=%v running=%v details=%s\n", st.Installed, st.Running, strings.TrimSpace(st.Details))
		return nil
	default:
		return fmt.Errorf("unknown service action: %s", sub)
	}
}

func cmdDoctor(args []string) error {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	cfgPath := fs.String("config", config.DefaultPath(), "Path to host.json config file")
	if err := fs.Parse(args); err != nil {
		return err
	}

	fmt.Printf("CC-AGENT Host Doctor (%s, protocol %s)\n", HostVersion, protocol.ProtocolVersion)
	fmt.Printf("  OS/Arch:          %s/%s\n", runtime.GOOS, runtime.GOARCH)
	fmt.Printf("  Default Clone:    %s\n", config.DefaultCloneRootForOS())
	fmt.Printf("  Config Path:      %s\n", *cfgPath)

	if cfg, err := config.Load(*cfgPath); err == nil {
		fmt.Printf("  Paired Host:      %s (%s -> %s)\n", cfg.HostID, cfg.Name, cfg.CloudURL)
	} else {
		fmt.Printf("  Paired Host:      not paired (%v)\n", err)
	}

	// Verify shutdown/reboot hard guard is active
	res := guard.CheckCommand("shutdown -h now")
	fmt.Printf("  Power Guard:      blocked_shutdown=%v (%s)\n", !res.Allowed, res.Rule)

	fmt.Println("  Local CLIs:")
	for _, cli := range sysinfo.ProbeCLIs() {
		status := "missing"
		if cli.Installed {
			status = fmt.Sprintf("installed (%s) credDirPresent=%v", cli.Version, cli.CredentialPresent)
		}
		fmt.Printf("    - %-12s %s\n", cli.Kind, status)
	}
	return nil
}
