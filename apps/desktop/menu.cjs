const { Menu } = require('electron');

function installApplicationMenu(onAction) {
  const mac = process.platform === 'darwin';
  const item = (role, label) => ({ role, label });
  const separator = { type: 'separator' };
  const workspaceItem = (id, label) => ({
    id,
    label,
    enabled: false,
    click: () => onAction(id),
  });
  const menu = Menu.buildFromTemplate([
    ...(mac
      ? [
          {
            label: '轻喵',
            submenu: [
              item('about', '关于轻喵'),
              ...(process.arch === 'arm64'
                ? [
                    {
                      id: 'computer-permissions',
                      label: '电脑操作权限…',
                      click: () => require('./computer-request.cjs').showComputerPermissions(),
                    },
                  ]
                : []),
              separator,
              item('services', '服务'),
              separator,
              item('hide', '隐藏轻喵'),
              item('hideOthers', '隐藏其他应用'),
              item('unhide', '显示全部应用'),
              separator,
              item('quit', '退出轻喵'),
            ],
          },
        ]
      : []),
    {
      label: '文件',
      submenu: [
        workspaceItem('settings', '设置'),
        separator,
        workspaceItem('logout', '退出登录'),
        item('quit', '退出轻喵'),
      ],
    },
    {
      label: '编辑',
      submenu: [
        item('undo', '撤销'),
        item('redo', '重做'),
        separator,
        item('cut', '剪切'),
        item('copy', '复制'),
        item('paste', '粘贴'),
        ...(mac ? [item('pasteAndMatchStyle', '粘贴并匹配样式')] : []),
        item('delete', '删除'),
        item('selectAll', '全选'),
        ...(mac
          ? [
              separator,
              {
                label: '朗读',
                submenu: [item('startSpeaking', '开始朗读'), item('stopSpeaking', '停止朗读')],
              },
            ]
          : []),
      ],
    },
    {
      label: '视图',
      submenu: [
        item('reload', '重新加载'),
        item('forceReload', '强制重新加载'),
        item('toggleDevTools', '切换开发者工具'),
        separator,
        item('resetZoom', '实际大小'),
        item('zoomIn', '放大'),
        item('zoomOut', '缩小'),
        separator,
        item('togglefullscreen', '切换全屏'),
      ],
    },
    {
      label: '窗口',
      submenu: [
        item('minimize', '最小化'),
        ...(mac ? [item('zoom', '缩放窗口'), item('front', '将全部窗口置于前台')] : []),
        item('close', '关闭窗口'),
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);
  return (enabled) => {
    menu.getMenuItemById('settings').enabled = enabled;
    menu.getMenuItemById('logout').enabled = enabled;
  };
}

module.exports = { installApplicationMenu };
