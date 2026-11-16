// Fixed host compilation of prepared observer actions. Never accepts selectors,
// page code or an unobserved physical command as dispatch authority.
const keys = {
  UP: 'Up', DOWN: 'Down', LEFT: 'Left', RIGHT: 'Right', SPACE: 'Space',
  ENTER: 'Return', ESCAPE: 'Escape', SHIFT: 'Shift',
};
function browserInputCommand(action, text) {
  const common = { operation: action.operation, actionId: action.id };
  const target = { node: action.node, label: action.label };
  switch (action.operation) {
    case 'CLICK':
      return { ...common, target, x: Math.round(action.x), y: Math.round(action.y) };
    case 'TYPE_TEXT':
      if (typeof text !== 'string' || text.length > 1000) throw Error('Invalid bounded field text');
      return { ...common, target, text };
    case 'SELECT':
      return { ...common, target, value: action.value };
    case 'PRESS_KEY':
      return { ...common, key: keys[action.key] || action.key, holdMs: action.holdMs };
    case 'SCROLL_DOWN':
    case 'SCROLL_UP':
      // Electron's wheel delta has the opposite sign from DOM WheelEvent.deltaY.
      return { ...common, x: 500, y: 350, deltaY: action.operation === 'SCROLL_DOWN' ? -500 : 500, deltaX: 0 };
    case 'WAIT':
      return { ...common, waitMs: 1000 };
    default:
      throw Error('Unsupported observed action');
  }
}
module.exports = { browserInputCommand };
