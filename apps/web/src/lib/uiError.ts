import { ApiError } from './api';

const EXACT_ERROR_MAP: Record<string, string> = {
  'Invalid task payload': '任务参数校验未通过，请检查必填项后重试',
  'Invalid reorder payload': '排序参数无效，请刷新后重试',
  'Task not found': '未找到该任务，可能已被删除或已归档清理',
  'Invalid event sequence number': '历史事件序号无效',
  'Event not found': '未找到对应历史记录',
  'Invalid lifecycle payload': '会话状态更新参数无效',
  'AutomationScheduler is not configured': '服务端定时调度器尚未启用，请联系管理员检查配置',
  'Invalid watchdog payload': '看门狗配置参数无效，请检查后重试',
  'path query param required': '缺少文件路径参数',
  'Invalid finish payload': '结案操作参数无效，请刷新后重试',
  'Session service not configured': '服务端会话引擎未就绪，请稍后重试',
  'Invalid message payload': '发送内容格式无效，请检查后重试',
  'Invalid queue item update': '排队指令更新参数无效',
  'Invalid settings update': '设置项参数无效，请检查后重试',
  'Invalid diff comment payload': '批注内容格式无效，请检查后重试',
  'Invalid comment update payload': '批注更新参数无效',
  'Comment not found': '该批注已不存在或已被删除',
  'No pending inline diff comments to send': '当前没有待发送的批注',
  'Invalid turnSeq': '检查点回合号无效',
  'Invalid rewind payload': '回退检查点参数无效',
  'Invalid context action payload': '上下文操作参数无效',
  'Invalid fork payload': '分叉会话参数无效',
  'Invalid switch-preflight payload': '切换预检参数无效',
  'Unauthorized': '登录状态已过期，请重新登录',
  'Invalid CSRF token': '安全校验令牌已失效，请刷新页面后重试',
  'Forbidden': '无权执行此操作',
  'Host offline': '目标宿主机当前离线，请恢复连接后再试',
  'Host not found': '未找到对应宿主机，可能已被撤销或移除',
  'Project not found': '未找到对应项目，可能已被移除',
  'Channel not found': '未找到对应模型渠道，可能已被删除',
  'Approval not found': '该审批请求已不存在，可能已在其他端处理',
  'Approval already resolved': '该审批已在其他端处理完成',
};

const HAS_CJK_RE = /[\u4e00-\u9fff]/;

function isAbortLike(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name ?? '') : '';
  const msg = 'message' in err ? String((err as { message?: unknown }).message ?? '') : '';
  return name === 'AbortError' || name === 'TimeoutError' || /aborted|timed?\s*out/i.test(msg);
}

function isNetworkLike(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const msg = 'message' in err ? String((err as { message?: unknown }).message ?? '') : '';
  return (
    /failed to fetch|networkerror|load failed|err_network|econnrefused|fetch failed|the internet connection appears to be offline/i.test(
      msg,
    )
  );
}

export function formatWebAuthnUiError(err: unknown, fallback = '通行密钥认证失败，请重试'): string {
  if (err instanceof ApiError) {
    return formatUiError(err, fallback);
  }
  const name =
    err && typeof err === 'object' && 'name' in err
      ? String((err as { name?: unknown }).name ?? '')
      : '';
  const msg =
    err && typeof err === 'object' && 'message' in err
      ? String((err as { message?: unknown }).message ?? '')
      : '';

  if (name === 'NotAllowedError') {
    return '已取消或超时未完成通行密钥验证（可重试或改用 TOTP 验证码）';
  }
  if (name === 'InvalidStateError') {
    return '当前设备的通行密钥已绑定过，无需重复绑定';
  }
  if (name === 'NotSupportedError') {
    return '当前浏览器或设备不支持通行密钥（Passkey），请改用 TOTP 验证码';
  }
  if (name === 'SecurityError') {
    return '当前访问地址不支持通行密钥（需 HTTPS 或 localhost），请检查访问域名';
  }
  if (name === 'AbortError') {
    return '通行密钥验证已中止，请重试';
  }
  if (msg && HAS_CJK_RE.test(msg)) {
    return msg;
  }
  return formatUiError(err, fallback);
}

export function formatHttpStatusMessage(status: number, fallback: string): string {
  if (status === 401) return '登录状态已过期，请重新登录';
  if (status === 403) return '无权执行此操作或安全令牌失效，请刷新页面后重试';
  if (status === 404) return '请求的资源不存在或已被删除';
  if (status === 408 || status === 504) return '请求超时，服务端或宿主机暂未响应，请稍后重试';
  if (status === 409) return '当前状态发生冲突，请刷新最新状态后重试';
  if (status === 413) return '提交内容或附件体积过大，请精简后重试';
  if (status === 429) return '请求过于频繁或配额已达上限，请稍后再试';
  if (status >= 500) return `服务端暂时不可用（HTTP ${status}），请稍后重试`;
  return fallback;
}

export function formatUiError(err: unknown, fallback = '操作失败，请稍后重试'): string {
  if (!err) return fallback;

  if (err instanceof ApiError) {
    const raw = (err.message || '').trim();
    if (err.isTimeout) {
      return '请求超时，请检查网络或宿主机连接状态后重试';
    }
    if (err.isNetwork) {
      return '网络连接中断，请检查网络状态后重试';
    }
    if (raw && EXACT_ERROR_MAP[raw]) {
      return EXACT_ERROR_MAP[raw]!;
    }
    if (/^HTTP \d{3}$/i.test(raw)) {
      return formatHttpStatusMessage(err.status, fallback);
    }
    if (raw && HAS_CJK_RE.test(raw)) {
      return raw;
    }
    if (/already\s+resolved|already\s+decided/i.test(raw)) {
      return '该审批已在其他端处理完成，请刷新查看最新状态';
    }
    if (/not\s+found/i.test(raw)) {
      return formatHttpStatusMessage(404, fallback);
    }
    if (/offline|disconnected|not\s+connected/i.test(raw)) {
      return '目标宿主机当前离线，请确认宿主机在线后重试';
    }
    if (/timeout|timed\s*out/i.test(raw)) {
      return '请求超时，请稍后重试';
    }
    if (/unauthorized|session\s+expired|not\s+authenticated/i.test(raw)) {
      return formatHttpStatusMessage(401, fallback);
    }
    if (/csrf/i.test(raw)) {
      return formatHttpStatusMessage(403, fallback);
    }
    if (/rate\s*limit|too\s+many\s+requests/i.test(raw)) {
      return formatHttpStatusMessage(429, fallback);
    }
    if (err.status >= 400) {
      return formatHttpStatusMessage(err.status, raw || fallback);
    }
    return raw || fallback;
  }

  if (isAbortLike(err)) {
    return '请求超时或已取消，请稍后重试';
  }
  if (isNetworkLike(err)) {
    return '网络连接异常，请检查网络后重试';
  }

  const raw =
    err instanceof Error
      ? err.message.trim()
      : typeof err === 'string'
        ? err.trim()
        : '';

  if (!raw) return fallback;
  if (EXACT_ERROR_MAP[raw]) return EXACT_ERROR_MAP[raw]!;
  if (HAS_CJK_RE.test(raw)) return raw;
  if (/^HTTP (\d{3})$/i.test(raw)) {
    const code = Number(raw.slice(5));
    return formatHttpStatusMessage(code, fallback);
  }
  return fallback;
}

export function extractRawErrorDetail(err: unknown): string | null {
  if (!err) return null;
  const raw =
    err instanceof Error
      ? err.message.trim()
      : typeof err === 'string'
        ? err.trim()
        : '';
  return raw || null;
}
