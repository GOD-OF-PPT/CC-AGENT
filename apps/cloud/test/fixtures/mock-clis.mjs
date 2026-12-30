#!/usr/bin/env node
/**
 * Deterministic Mock CLI simulator speaking the exact verified wire protocols for all 4 harnesses:
 * - codex: `codex app-server` JSON-RPC 2.0
 * - claude: `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`
 * - droid: `droid exec --output-format acp` (ACP JSON-RPC 2.0) + `stream-jsonrpc` model listing
 * - agy: `agy acp --stdio` (ACP JSON-RPC 2.0)
 *
 * Usage: node mock-clis.mjs <codex|claude|droid|agy> [cli-args...]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const mode = process.argv[2];
const cliArgs = process.argv.slice(3);

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function getFlag(flag) {
  const idx = cliArgs.indexOf(flag);
  if (idx >= 0 && idx + 1 < cliArgs.length) {
    return cliArgs[idx + 1];
  }
  return '';
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

if (mode === 'codex') {
  runCodex();
} else if (mode === 'claude') {
  runClaude();
} else if (mode === 'droid' && cliArgs.includes('stream-jsonrpc')) {
  runDroidFactoryRpc();
} else if (mode === 'agy' && cliArgs.includes('usage')) {
  process.stdout.write('{"groups":[]}\n');
  process.exit(0);
} else if (mode === 'droid' || mode === 'agy') {
  runAcp(mode);
} else {
  process.stderr.write(`Unknown mock CLI mode: ${mode}\n`);
  process.exit(1);
}

function runCodex() {
  let threadId = `thr_codex_${crypto.randomBytes(4).toString('hex')}`;
  let pendingApproval = null;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // Response to server-initiated approval RPC
    if (msg.id !== undefined && !msg.method && pendingApproval && String(msg.id) === String(pendingApproval.id)) {
      const handler = pendingApproval.resolve;
      pendingApproval = null;
      handler(msg.result ?? {});
      return;
    }

    switch (msg.method) {
      case 'initialize':
        send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'mock-codex', version: '0.1.0' } } });
        break;
      case 'initialized':
        break;
      case 'config/read':
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            config: {
              model: 'gpt-6.2-sol',
              model_reasoning_effort: 'xhigh',
            },
          },
        });
        break;
      case 'model/list':
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            data: [
              {
                id: 'gpt-6.2-sol',
                displayName: 'GPT-6.2 Sol',
                supportedReasoningEfforts: [{ effort: 'high' }, { effort: 'xhigh' }],
              },
            ],
          },
        });
        break;
      case 'account/read':
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            account: {
              type: 'chatgpt',
              email: 'test@cc-agent.local',
              planType: 'pro',
            },
          },
        });
        break;
      case 'account/rateLimits/read':
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            rateLimits: {
              primary: {
                usedPercent: 42,
                resetsAt: Math.floor(Date.now() / 1000) + 3600,
              },
            },
          },
        });
        break;
      case 'thread/start':
        threadId = `thr_codex_${crypto.randomBytes(4).toString('hex')}`;
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: threadId } } });
        break;
      case 'thread/resume': {
        const reqTid = String(msg.params?.threadId || '');
        if (reqTid.startsWith('locked_')) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32600,
              message: `thread ${reqTid} already has an active writer`,
            },
          });
          break;
        }
        threadId = reqTid || threadId;
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: threadId } } });
        break;
      }
      case 'thread/fork':
        threadId = `thr_codex_fork_${crypto.randomBytes(4).toString('hex')}`;
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: threadId } } });
        break;
      case 'turn/interrupt':
        send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
        break;
      case 'turn/start': {
        const inputs = Array.isArray(msg.params?.input) ? msg.params.input : [];
        const text = inputs
          .filter((i) => i.type === 'text')
          .map((i) => i.text)
          .join('\n');
        const turnId = `turn_${crypto.randomBytes(3).toString('hex')}`;
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });

        const finishTurn = (summaryText) => {
          send({
            jsonrpc: '2.0',
            method: 'item/reasoning/delta',
            params: { delta: 'Reviewing worktree changes...' },
          });
          send({
            jsonrpc: '2.0',
            method: 'item/agentMessage/delta',
            params: { delta: summaryText },
          });
          send({
            jsonrpc: '2.0',
            method: 'thread/tokenUsage/updated',
            params: { inputTokens: 600, outputTokens: 250, totalTokens: 850 },
          });
          send({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { turnId },
          });
        };

        if (text.includes('[GENERATE_IMAGE]')) {
          const assetsDir = path.join(process.cwd(), '.agents', 'task', 'assets');
          fs.mkdirSync(assetsDir, { recursive: true });
          const imgName = `design-${Date.now().toString(36)}.png`;
          const savedPath = path.join(assetsDir, imgName);
          // Minimal valid 1x1 transparent PNG
          const pngB64 =
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
          fs.writeFileSync(savedPath, Buffer.from(pngB64, 'base64'));
          send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              item: {
                type: 'imageGeneration',
                savedPath,
                prompt: text.slice(0, 140),
              },
            },
          });
          finishTurn(`Codex generated design asset at ${imgName}`);
        } else if (text.includes('[WORKFLOW_FIX]')) {
          fs.writeFileSync(
            path.join(process.cwd(), 'workflow_fixed.txt'),
            `fixed review issues at ${new Date().toISOString()}\n`,
          );
          finishTurn('Codex applied workflow review fixes.');
        } else if (text.includes('[NEED_APPROVAL]')) {
          const reqId = `apr_codex_${crypto.randomBytes(3).toString('hex')}`;
          pendingApproval = {
            id: reqId,
            resolve: (res) => {
              const decision = res?.decision ?? 'decline';
              if (decision === 'accept') {
                fs.writeFileSync(
                  path.join(process.cwd(), 'codex_approved.txt'),
                  `codex approved push at ${new Date().toISOString()}\n`,
                );
              }
              finishTurn(`Codex approval outcome: ${decision}`);
            },
          };
          send({
            jsonrpc: '2.0',
            id: reqId,
            method: 'item/commandExecution/requestApproval',
            params: {
              command: 'git push origin main',
              parsedCmd: 'git push origin main',
              reason: 'Push branch to remote',
            },
          });
        } else if (text.includes('Diff 行内审查意见')) {
          fs.writeFileSync(
            path.join(process.cwd(), 'codex_output.txt'),
            `codex fixed inline review comments:\n${text}\n`,
          );
          finishTurn('Codex applied inline review comments cleanly.');
        } else {
          fs.writeFileSync(
            path.join(process.cwd(), 'codex_output.txt'),
            `codex initial work\nprompt=${text}\n`,
          );
          finishTurn(`Codex completed work in ${path.basename(process.cwd())}.`);
        }
        break;
      }
    }
  });
}

function runClaude() {
  const resumeId = getFlag('--resume');
  const sessionId = resumeId || `cls_mock_${crypto.randomBytes(4).toString('hex')}`;
  let pendingCtrl = null;

  send({ type: 'system', subtype: 'init', session_id: sessionId });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.type === 'control_response' && pendingCtrl) {
      const resp = msg.response;
      if (resp?.request_id === pendingCtrl.id) {
        const handler = pendingCtrl.resolve;
        pendingCtrl = null;
        handler(resp.response ?? {});
      }
      return;
    }

    if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
      send({
        type: 'result',
        session_id: sessionId,
        is_error: false,
        result: 'interrupted',
      });
      return;
    }

    if (msg.type === 'user') {
      const blocks = Array.isArray(msg.message?.content) ? msg.message.content : [];
      const text = blocks.map((b) => b.text || '').join('\n');

      if (text.includes('[SUPERVISOR_WAKE]')) {
        send({
          type: 'assistant',
          session_id: sessionId,
          message: {
            content: [
              {
                type: 'text',
                text: 'Supervisor read-only review complete: progress aligned with plan, no drift detected.',
              },
            ],
          },
        });
        send({
          type: 'result',
          session_id: sessionId,
          is_error: false,
          usage: { inputTokens: 210, outputTokens: 80 },
        });
        return;
      }

      if (text.includes('[SIMULATE_RATE_LIMIT]')) {
        fs.writeFileSync(
          path.join(process.cwd(), 'claude_partial.txt'),
          `partial implementation before rate limit\n`,
        );
        send({
          type: 'assistant',
          session_id: sessionId,
          message: {
            content: [{ type: 'text', text: 'Started auth migration before hitting rate limit.' }],
          },
        });
        send({
          type: 'result',
          session_id: sessionId,
          is_error: true,
          result: 'rate_limit_error: Claude Opus 5.5 quota exceeded (429)',
        });
        return;
      }

      if (text.includes('[RICH_TURN]')) {
        fs.writeFileSync(
          path.join(process.cwd(), 'claude_rich.txt'),
          'export const richTurn = true;\nexport const lineTwo = "verified";\nexport const lineThree = "ok";\n',
        );
        const longPlan = [
          '# 阶段性实施计划：时间线与输入框体验升级',
          '',
          '## 1. 目标范围',
          '- 补齐时间线时序归位、智能贴底与 ⌘F 搜索',
          '- 补齐消息级复制/回复/回退重编/分叉操作',
          '- 补齐结构化 Todo、问答卡、计划卡与 Mermaid 渲染',
          '',
          '## 2. 实施步骤',
          ...Array.from({ length: 24 }, (_, idx) => `${idx + 1}. 步骤 ${idx + 1}：核验组件交互、样式主题与边界测试`),
        ].join('\n');

        send({
          type: 'assistant',
          session_id: sessionId,
          message: {
            content: [
              {
                type: 'thinking',
                thinking: '**分析需求**\n正在梳理 tuilan-demo 架构并生成结构化 Todo、文件修改与验收计划。',
              },
              {
                type: 'tool_use',
                id: 'tu_rich_todo',
                name: 'TodoWrite',
                input: {
                  todos: [
                    { content: '梳理目录结构与入口文件', status: 'completed' },
                    { content: '写入 claude_rich.txt 示例改动', status: 'in_progress', activeForm: '正在写入 claude_rich.txt' },
                    { content: '补充回归单测与视觉验收', status: 'pending' },
                  ],
                },
              },
              {
                type: 'tool_use',
                id: 'tu_rich_edit',
                name: 'Edit',
                input: {
                  file_path: 'claude_rich.txt',
                  old_string: 'export const richTurn = false;',
                  new_string: 'export const richTurn = true;\nexport const lineTwo = "verified";\nexport const lineThree = "ok";',
                },
              },
              {
                type: 'tool_use',
                id: 'tu_rich_question',
                name: 'AskUserQuestion',
                input: {
                  questions: [
                    {
                      header: '发布策略',
                      question: '本次验收通过后选择哪种发布方式？',
                      multiSelect: false,
                      options: [
                        { label: '立即全量上线', description: '直接构建镜像并重启生产容器' },
                        { label: '先灰度观察', description: '保留旧版本回滚路径' },
                      ],
                    },
                    {
                      header: '验收范围',
                      question: '需要重点复核哪些主题与断点？（可多选）',
                      multiSelect: true,
                      options: [
                        { label: '暗色主题', description: '默认 Monochrome Dark' },
                        { label: '亮色主题', description: 'Quiet Light 对比度' },
                        { label: '390px 窄屏', description: '移动端与侧栏挤压无溢出' },
                      ],
                    },
                  ],
                },
              },
              {
                type: 'tool_use',
                id: 'tu_rich_plan',
                name: 'ExitPlanMode',
                input: {
                  plan: longPlan,
                },
              },
              {
                type: 'text',
                text: [
                  '已完成富文本验收样本生成，可点击 `src/index.ts:3` 直接定位到第 3 行查看入口代码。',
                  '',
                  '```mermaid',
                  'graph TD',
                  '  A[用户输入] --> B[结构化时间线]',
                  '  B --> C[检查点与Diff]',
                  '```',
                  '',
                  '```ts',
                  'export function verifyRichTimeline(step: number): string {',
                  '  const status = step > 0 ? "PASS" : "PENDING";',
                  '  return `timeline:${step}:${status}`;',
                  '}',
                  '```',
                ].join('\n'),
              },
            ],
          },
        });
        send({
          type: 'result',
          session_id: sessionId,
          is_error: false,
          usage: {
            input_tokens: 12400,
            cache_creation_input_tokens: 4200,
            cache_read_input_tokens: 18600,
            output_tokens: 1950,
          },
        });
        return;
      }

      if (text.includes('[SLOW]')) {
        send({
          type: 'assistant',
          session_id: sessionId,
          message: {
            content: [
              {
                type: 'thinking',
                thinking: '**执行长耗时排查**\n正在等待后台编译与回归检查完成…',
              },
            ],
          },
        });
        setTimeout(() => {
          send({
            type: 'assistant',
            session_id: sessionId,
            message: {
              content: [{ type: 'text', text: `慢速任务已完成：${text.slice(0, 80)}` }],
            },
          });
          send({
            type: 'result',
            session_id: sessionId,
            is_error: false,
            usage: { input_tokens: 3200, output_tokens: 450 },
          });
        }, 8000);
        return;
      }

      if (text.includes('[NEED_APPROVAL]')) {
        const reqId = `cl_req_${crypto.randomBytes(3).toString('hex')}`;
        const origInput = { command: 'git push origin main', description: 'Push feature branch' };
        pendingCtrl = {
          id: reqId,
          resolve: (res) => {
            const behavior = res?.behavior ?? 'deny';
            const preserved = res?.updatedInput?.command === origInput.command;
            if (behavior === 'allow') {
              fs.writeFileSync(
                path.join(process.cwd(), 'claude_approved.txt'),
                `claude approved updatedInputPreserved=${preserved}\n`,
              );
            }
            send({
              type: 'assistant',
              session_id: sessionId,
              message: {
                content: [
                  {
                    type: 'text',
                    text: `Claude approval outcome: ${behavior} updatedInputPreserved=${preserved}`,
                  },
                ],
              },
            });
            send({
              type: 'result',
              session_id: sessionId,
              is_error: false,
              usage: { input_tokens: 420, output_tokens: 180 },
            });
          },
        };
        send({
          type: 'control_request',
          session_id: sessionId,
          request_id: reqId,
          request: {
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            input: origInput,
          },
        });
        return;
      }

      fs.writeFileSync(path.join(process.cwd(), 'claude_output.txt'), `claude work\nprompt=${text}\n`);
      send({
        type: 'assistant',
        session_id: sessionId,
        message: {
          content: [
            { type: 'thinking', thinking: 'Checking task requirements' },
            { type: 'text', text: `Claude completed: ${text.slice(0, 80)}` },
          ],
        },
      });
      send({
        type: 'result',
        session_id: sessionId,
        is_error: false,
        usage: { input_tokens: 510, output_tokens: 210 },
      });
    }
  });
}

function runDroidFactoryRpc() {
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.method === 'droid.initialize_session') {
      send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    } else if (msg.method === 'droid.list_models') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          models: [
            {
              id: 'claude-opus-5-5',
              modelId: 'claude-opus-5-5',
              modelProvider: 'anthropic',
              displayName: 'Claude Opus 5.5',
              supportedReasoningEfforts: ['medium', 'high'],
              defaultReasoningEffort: 'high',
              isCustom: false,
            },
            {
              id: 'custom:my-private-endpoint',
              modelId: 'custom:my-private-endpoint',
              displayName: 'Should Be Filtered',
              isCustom: true,
            },
          ],
        },
      });
    }
  });
}

function runAcp(harness) {
  let sessionId = `${harness}_acp_${crypto.randomBytes(4).toString('hex')}`;
  let selectedModel = getFlag('-m') || '';
  let pendingPerm = null;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // Response to server-initiated session/request_permission
    if (msg.id !== undefined && !msg.method && pendingPerm && String(msg.id) === String(pendingPerm.id)) {
      const handler = pendingPerm.resolve;
      pendingPerm = null;
      handler(msg.result ?? {});
      return;
    }

    switch (msg.method) {
      case 'initialize':
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        break;
      case 'session/new': {
        if (msg.params?.model) {
          selectedModel = msg.params.model;
        }
        if (Array.isArray(msg.params?.mcpServers)) {
          for (const srv of msg.params.mcpServers) {
            if (!srv || !Array.isArray(srv.env)) continue;
            for (const entry of srv.env) {
              if (entry && entry.name === 'CC_MCP_READY_FILE' && typeof entry.value === 'string' && entry.value) {
                try {
                  fs.writeFileSync(entry.value, 'ready\n');
                } catch {
                  // ignore
                }
              }
            }
          }
        }
        sessionId = `${harness}_acp_${crypto.randomBytes(4).toString('hex')}`;
        if (harness === 'agy' && !selectedModel) {
          selectedModel = 'gemini-4-carbon-high';
        }
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId,
            ...(harness === 'agy'
              ? {
                  models: {
                    currentModelId: selectedModel,
                    availableModels: [
                      { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
                      { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
                      { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
                    ],
                  },
                }
              : {}),
          },
        });
        break;
      }
      case 'session/load':
      case 'session/resume': {
        if (Array.isArray(msg.params?.mcpServers)) {
          for (const srv of msg.params.mcpServers) {
            if (!srv || !Array.isArray(srv.env)) continue;
            for (const entry of srv.env) {
              if (entry && entry.name === 'CC_MCP_READY_FILE' && typeof entry.value === 'string' && entry.value) {
                try {
                  fs.writeFileSync(entry.value, 'ready\n');
                } catch {
                  // ignore
                }
              }
            }
          }
        }
        sessionId = msg.params?.sessionId || sessionId;
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
        break;
      }
      case 'session/set_model':
        if (msg.params?.modelId) {
          selectedModel = msg.params.modelId;
        } else if (msg.params?.model) {
          selectedModel = msg.params.model;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { ok: true, modelId: selectedModel } });
        break;
      case 'session/set_config_option':
        if (msg.params?.configId === 'model' && msg.params?.value) {
          selectedModel = msg.params.value;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
        break;
      case 'session/cancel':
        break;
      case 'session/prompt': {
        const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
        const text = blocks
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('\n');
        const imageBlocks = blocks.filter((b) => b.type === 'image').length;
        const promptReqId = msg.id;

        const finishPrompt = (replyText) => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: `${harness} inspecting worktree` },
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: replyText },
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'usage_update',
                usage: { inputTokens: 320, outputTokens: 160 },
              },
            },
          });
          send({ jsonrpc: '2.0', id: promptReqId, result: { stopReason: 'end_turn' } });
        };

        if (text.includes('[GENERATE_IMAGE]')) {
          const assetsDir = path.join(process.cwd(), '.agents', 'task', 'assets');
          fs.mkdirSync(assetsDir, { recursive: true });
          const imgName = `design-${Date.now().toString(36)}.png`;
          const savedPath = path.join(assetsDir, imgName);
          const pngB64 =
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
          fs.writeFileSync(savedPath, Buffer.from(pngB64, 'base64'));
          finishPrompt(`${harness} generated design asset at ${imgName}`);
          return;
        } else if (text.includes('[WORKFLOW_FIX]')) {
          fs.writeFileSync(
            path.join(process.cwd(), 'workflow_fixed.txt'),
            `fixed review issues at ${new Date().toISOString()}\n`,
          );
          finishPrompt(`${harness} applied workflow review fixes.`);
          return;
        } else if (text.includes('[NEED_APPROVAL]')) {
          const permId = `acp_perm_${crypto.randomBytes(3).toString('hex')}`;
          pendingPerm = {
            id: permId,
            resolve: (res) => {
              const chosen = res?.outcome?.optionId ?? res?.outcome?.outcome ?? 'cancelled';
              if (chosen === 'allow_once') {
                fs.writeFileSync(
                  path.join(process.cwd(), `${harness}_approved.txt`),
                  `${harness} approved model=${selectedModel}\n`,
                );
              }
              finishPrompt(`${harness} approval outcome: ${chosen} model=${selectedModel}`);
            },
          };
          send({
            jsonrpc: '2.0',
            id: permId,
            method: 'session/request_permission',
            params: {
              toolCall: {
                title: 'git push origin main',
                kind: 'execute',
                rawInput: { command: 'git push origin main' },
              },
              options: [
                { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
                { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' },
              ],
            },
          });
          return;
        }

        if (text.includes('[WORKFLOW_REVIEW]')) {
          const fixedExists = fs.existsSync(path.join(process.cwd(), 'workflow_fixed.txt'));
          const verdict = fixedExists
            ? 'All findings addressed cleanly.\nVERDICT: PASS'
            : 'Missing regression check.\nVERDICT: NEEDS_CHANGES';
          finishPrompt(`${harness} review result: ${verdict}`);
          return;
        }

        const handoffPath = path.join(process.cwd(), '.agents', 'task', 'handoff.md');
        const handoffFound = fs.existsSync(handoffPath);
        fs.writeFileSync(
          path.join(process.cwd(), `${harness}_output.txt`),
          `${harness} model=${selectedModel} handoffFound=${handoffFound} imageBlocks=${imageBlocks}\n`,
        );
        finishPrompt(
          `${harness} completed (model=${selectedModel}, handoffFound=${handoffFound}, imageBlocks=${imageBlocks})`,
        );
        break;
      }
    }
  });
}
