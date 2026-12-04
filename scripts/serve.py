#!/usr/bin/env python3
"""FundPilot 本地开发服务器。

相比 `python3 -m http.server` 的关键差异：
- 响应统一带 Cache-Control: no-store，移动设备不再使用启发式缓存，
  修改后局域网设备刷新即生效，无需手动清缓存；
- 绑定 0.0.0.0，局域网内手机/平板可通过本机 IP 直接访问。

用法：python3 scripts/serve.py [端口]（默认 8000）
"""

import functools
import socket
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer


class NoCacheHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store, must-revalidate')
        self.send_header('Expires', '0')
        super().end_headers()


def lan_ip():
    """探测默认路由出口 IP（无外网时返回 None）。"""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('8.8.8.8', 80))
        ip = s.getsockname()[0]
        s.close()
        return ip if not ip.startswith('127.') else None
    except OSError:
        return None


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    handler = functools.partial(NoCacheHandler, directory='.')
    server = ThreadingHTTPServer(('0.0.0.0', port), handler)
    print('FundPilot 开发服务已启动（Cache-Control: no-store）', flush=True)
    print(f'  本机访问:   http://localhost:{port}/', flush=True)
    ip = lan_ip()
    if ip:
        print(f'  局域网访问: http://{ip}:{port}/', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\n已停止')


if __name__ == '__main__':
    main()
