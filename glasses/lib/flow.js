// Screen states and their toolbar actions. Pure functions so they can be tested
// without the glasses runtime.
//   idle -> recording -> working -> draft -> sending -> sent
//                                       \-> (cancel) idle          any -> error
export const PHASES = ['idle', 'recording', 'working', 'pick', 'draft', 'sending', 'sent', 'error'];

const ACTIONS = {
  idle: [{ id: 'talk', label: '说话' }],
  recording: [{ id: 'stop', label: '结束' }, { id: 'abort', label: '取消' }],
  draft: [{ id: 'send', label: '发送' }, { id: 'redo', label: '重说' }, { id: 'change', label: '换人' }, { id: 'cancel', label: '取消' }],
  sent: [{ id: 'new', label: '再写' }],
  error: [{ id: 'redo', label: '重说' }, { id: 'new', label: '返回' }],
};

export function actionsFor(phase) {
  return (ACTIONS[phase] || []).map((a) => ({ ...a }));
}

export function statusFor(phase) {
  return { idle: '就绪', recording: '正在听', working: '正在起草', pick: '发给谁？', draft: '确认后发送',
    sending: '正在发送', sent: '已发送', error: '出错了' }[phase] || '';
}

// Recording may (re)start only when nothing is in flight.
export function canRecord(phase) {
  return phase === 'idle' || phase === 'pick' || phase === 'draft' || phase === 'sent' || phase === 'error';
}

// Recipient picker: one button per contact, then 重说 / 取消.
export function pickActions(names) {
  return names.map((name) => ({ id: 'pick:' + name, label: name }))
    .concat([{ id: 'redo', label: '重说' }, { id: 'cancel', label: '取消' }]);
}

export function moveFocus(focus, count, step) {
  if (count < 1) return 0;
  return (focus + step + count) % count;
}

export function sentMessage(result, draft) {
  return result.dry_run
    ? '演示邮件已保存'
    : `已发给 ${draft.contact}`;
}
