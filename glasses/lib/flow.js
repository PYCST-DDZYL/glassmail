// Screen states and their toolbar actions. Pure functions so they can be tested
// without the glasses runtime.
//   idle -> recording -> working -> draft -> sending -> sent
//                                       \-> (cancel) idle          any -> error
export const PHASES = ['idle', 'recording', 'working', 'draft', 'sending', 'sent', 'error'];

const ACTIONS = {
  recording: [{ id: 'stop', label: '说完了' }, { id: 'abort', label: '取消' }],
  draft: [{ id: 'send', label: '发送' }, { id: 'redo', label: '重说' }, { id: 'cancel', label: '取消' }],
  sent: [{ id: 'new', label: '再写一封' }],
  error: [{ id: 'redo', label: '重说' }, { id: 'new', label: '知道了' }],
};

export function actionsFor(phase) {
  return (ACTIONS[phase] || []).map((a) => ({ ...a }));
}

export function statusFor(phase) {
  return { idle: '就绪', recording: '正在听', working: '正在起草', draft: '确认后发送',
    sending: '正在发送', sent: '已发送', error: '出错了' }[phase] || '';
}

// A long press may (re)start recording only when nothing is in flight.
export function canRecord(phase) {
  return phase === 'idle' || phase === 'draft' || phase === 'sent' || phase === 'error';
}

export function moveFocus(focus, count, step) {
  if (count < 1) return 0;
  return (focus + step + count) % count;
}

export function sentMessage(result, draft) {
  return result.dry_run
    ? `演示模式：已写入服务器发件箱，没有真正发给 ${draft.contact}`
    : `已发给 ${draft.contact}`;
}
