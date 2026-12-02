// labels.js: page wording (docs/API.md §10 status table, §13). Every status is shown as
// an icon plus text; the icon is decorative (aria-hidden) and never the only cue.

export const STATE_TEXT = { stopped: '已停止', opening: '正在打开', running: '运行中', error: '错误', closing: '正在关闭' };
export const STATE_ICON = { stopped: '○', opening: '◔', running: '●', error: '⚠︎', closing: '◕' };
export const TYPE_TEXT = { serial: '串口', jlinkRtt: 'J-Link RTT', tcpClient: 'TCP 客户端', tcpServer: 'TCP 服务器', udp: 'UDP' };
export const TYPE_DESC = {
  serial: 'UART / RS232 / RS485 物理串口',
  jlinkRtt: 'SEGGER RTT 通道 0（USB 直连或已有服务）',
  tcpClient: '主动连接远程 TCP 设备或服务端',
  tcpServer: '本机监听端口，支持多对端独立收发',
  udp: '无连接数据报，严格保留报文边界与来源',
};
export const TYPE_ICON_SHAPES = {
  serial: [
    ['rect', { x: 3, y: 7, width: 18, height: 10, rx: 2 }],
    ['path', { d: 'M7 11h.01M11 11h.01M15 11h.01M7 14h10' }],
  ],
  jlinkRtt: [
    ['rect', { x: 5, y: 5, width: 14, height: 14, rx: 2 }],
    ['path', { d: 'M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3' }],
    ['path', { d: 'M9.5 15v-4l3 2.5L15 11v4' }],
  ],
  tcpClient: [
    ['rect', { x: 2, y: 8, width: 13, height: 8, rx: 2 }],
    ['path', { d: 'M15 12h7M19 9l3 3-3 3' }],
  ],
  tcpServer: [
    ['rect', { x: 9, y: 4, width: 13, height: 10, rx: 2 }],
    ['path', { d: 'M9 9H2M5 6L2 9l3 3M13 18h6M16 14v4' }],
  ],
  udp: [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['path', { d: 'M3 12h18M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18' }],
  ],
};
export const PARITY_TEXT = { none: '无校验', odd: '奇校验', even: '偶校验', mark: '标记', space: '空格' };
export const FLOW_TEXT = { none: '无流控', hardware: 'RTS/CTS', software: 'XON/XOFF' };

export const DISABLED = {
  unsupported: '首版不支持',
  expired: '会话已过期',
  nosession: '未打开会话',
  syncing: '同步中',
  notRunning: '通道未运行',
  needPeer: '请选择对端',
  noRemote: '未设置远端，只能接收',
  modbusBusy: 'Modbus 交易进行中',
  shutdown: '服务已退出',
  noChannel: '请先选择通道',
};

// modbus.frame status -> [text, icon, tone]
export const FRAME_STATUS = {
  ok: ['已解析', '✓', 'good'],
  matched: ['已匹配', '✓', 'good'],
  unmatched: ['未匹配', '≠', 'warn'],
  late: ['迟到应答', '!', 'warn'],
  duplicate: ['重复应答', '!', 'warn'],
  ambiguous: ['归属不明', '?', 'warn'],
  observed: ['已观察', '·', 'plain'],
  crc_error: ['CRC 错误', '✕', 'bad'],
  malformed: ['格式错误', '✕', 'bad'],
  unparsed: ['无法成帧', '✕', 'bad'],
  stale: ['残帧超时', '✕', 'bad'],
};
export const ROLE_TEXT = { request: '请求', response: '响应', undetermined: '请求/响应未判定' };

export const FC_NAME = {
  1: '读线圈', 2: '读离散输入', 3: '读保持寄存器', 4: '读输入寄存器',
  5: '写单个线圈', 6: '写单个寄存器', 15: '写多个线圈', 16: '写多个寄存器',
};
export const EXCEPTION_NAME = {
  1: '非法功能', 2: '非法数据地址', 3: '非法数据值', 4: '从站设备故障', 5: '确认',
  6: '从站设备忙', 8: '存储奇偶性差错', 10: '网关路径不可用', 11: '网关目标设备响应失败',
};
export const fcHex = (fc) => Number(fc).toString(16).toUpperCase().padStart(2, '0');

export const LINE_ERROR_TEXT = {
  framing: '帧错误', parity: '奇偶校验错误', overrun: '硬件溢出', rxOverflow: '接收缓冲区溢出', break: '线路中断',
};

// Next step shown with an error reason (ARCHITECTURE.md #ui 可操作状态).
export const NEXT_STEP = {
  port_busy: '端口被其他程序占用：关闭占用它的程序，再关闭后重新打开。',
  port_not_found: '找不到该端口：检查连接，点“刷新串口”后编辑通道。',
  device_lost: '设备已拔出：重新插入后，关闭再打开。',
  access_denied: '没有访问权限：确认端口未被占用后重试。',
  unsupported_settings: '驱动不支持该参数：编辑通道换用其他参数。',
  host_not_found: '找不到主机：检查主机名或 IP。',
  connect_timeout: '连接超时：确认设备在线、端口正确。',
  connection_refused: '连接被拒绝：确认对方端口正在监听。',
  network_unreachable: '网络不可达：检查网卡和路由。',
  connection_reset: '连接被重置：关闭后可重试。',
  address_in_use: '本地地址已被占用：换一个端口或关闭占用程序。',
  address_not_available: '本机没有该地址：编辑通道修改本地地址。',
  close_timeout: '关闭超时：再次点“关闭”清理状态。',
};

export const UNSUPPORTED_CAPS = [
  ['broadcast', '广播'], ['slaveSimulation', '从站模拟'], ['loopSend', '循环发送'],
  ['periodicPoll', '周期轮询'], ['autoReconnect', '自动重连'], ['scriptedWrite', '脚本写入'],
  ['can', 'CAN'], ['waveform', '波形'], ['diskCapture', '写盘采集'],
];

export function hostPort(host, port) {
  const h = String(host ?? '');
  return `${h.includes(':') ? `[${h}]` : h}:${port}`;
}

const PARITY_LETTER = { none: 'N', odd: 'O', even: 'E', mark: 'M', space: 'S' };
export function channelSummary(ch) {
  const s = (ch && ch.settings) || {};
  switch (ch && ch.type) {
    case 'serial': return `${s.portName} · ${s.baudRate} ${s.dataBits}${PARITY_LETTER[s.parity] || '?'}${s.stopBits}`;
    case 'jlinkRtt': return s.mode === 'bridge' ? `RTT 0 · ${hostPort(s.host, s.port)}`
      : `RTT 0 · ${s.device} · ${s.interface} ${s.speedKHz} kHz${s.serialNumber ? ` · S/N ${s.serialNumber}` : ''}`;
    case 'tcpClient': return hostPort(s.host, s.port);
    case 'tcpServer': return `监听 ${hostPort(s.localAddress, s.localPort)}`;
    case 'udp': return `${hostPort(s.localAddress, s.localPort)} → ${s.remoteAddress ? hostPort(s.remoteAddress, s.remotePort) : '无远端'}`;
    default: return '';
  }
}
export function channelChips(ch) {
  const s = (ch && ch.settings) || {};
  switch (ch && ch.type) {
    case 'serial':
      return [
        s.portName || '未设端口',
        String(s.baudRate || ''),
        `${s.dataBits}${PARITY_LETTER[s.parity] || '?'}${s.stopBits}`,
        FLOW_TEXT[s.flowControl] || '无流控',
      ].filter(Boolean);
    case 'jlinkRtt':
      return s.mode === 'bridge'
        ? ['RTT 0', '已有服务', hostPort(s.host, s.port)]
        : ['RTT 0', 'USB', s.device, `${s.interface} ${s.speedKHz} kHz`, s.serialNumber ? `S/N ${s.serialNumber}` : ''].filter(Boolean);
    case 'tcpClient':
      return ['TCP 客户端', hostPort(s.host, s.port), `超时 ${s.connectTimeoutMs} ms`];
    case 'tcpServer':
      return ['TCP 监听', hostPort(s.localAddress, s.localPort)];
    case 'udp':
      return ['UDP', `本地 ${hostPort(s.localAddress, s.localPort)}`, s.remoteAddress ? `远端 ${hostPort(s.remoteAddress, s.remotePort)}` : '仅接收'];
    default:
      return [];
  }
}
export function channelName(ch) {
  if (!ch) return '（未选择通道）';
  return ch.displayName || channelSummary(ch) || ch.id;
}

// State text for a channel runtime (API.md §13).
export function stateView(ch, rt) {
  const state = (rt && rt.state) || 'stopped';
  let text = STATE_TEXT[state] || state;
  if (state === 'running' && ch && ch.type === 'tcpServer') {
    const n = rt.peers ? rt.peers.length : 0;
    text += n ? ` · ${n} 个客户端` : ' · 无客户端';
  }
  return { state, icon: STATE_ICON[state] || '?', text };
}
