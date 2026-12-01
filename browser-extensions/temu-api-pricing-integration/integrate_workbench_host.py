"""Add the local host bridge to an existing API pricing build without data access."""
import json
from pathlib import Path

VERSION = '1.6.48.44'
CSS = '\n/* Local automation workbench embedding */\n:root[data-embedded="1"] body{min-width:0}\n:root[data-embedded="1"] .workbench-settings-body .settings{display:block}\n'

def apply(target, bridge=None):
    target = Path(target).resolve()
    bridge = Path(bridge) if bridge else Path(__file__).resolve().parents[1] / 'lifecycle/host-bridge.js'
    manifest_path = target / 'manifest.json'
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    if manifest.get('name') != 'Temu 上新核价助手（接口读取）':
        raise ValueError('Expected the API pricing extension; original extension will not be overwritten')
    if manifest.get('background', {}).get('service_worker') != 'lifecycle-background.js':
        raise ValueError('Unexpected extension background')
    local = ['http://127.0.0.1:8787/*', 'http://localhost:8787/*']
    manifest.update(version=VERSION, description='接口核价工作台接入本机自动核价模块，沿用当前扩展本地数据和队列。')
    manifest['host_permissions'] = list(dict.fromkeys([*manifest['host_permissions'], *local]))
    scripts = [row for row in manifest.get('content_scripts', []) if 'host-bridge.js' not in row.get('js', [])]
    scripts.append({'matches': local, 'js': ['host-bridge.js'], 'run_at': 'document_start'})
    manifest['content_scripts'] = scripts
    resources = [row for row in manifest.get('web_accessible_resources', []) if 'workbench.html' not in row.get('resources', [])]
    resources.append({'resources': ['workbench.html'], 'matches': local})
    manifest['web_accessible_resources'] = resources
    css_path = target / 'workbench.css'
    css = css_path.read_text(encoding='utf-8')
    if CSS.strip() not in css:
        css_path.write_text(css + CSS, encoding='utf-8')
    (target / 'host-bridge.js').write_bytes(bridge.read_bytes())
    instructions = target / '使用说明.md'
    note = '\n\nv1.6.48.44：支持在本机 TEMU 自动化“自动核价”模块内打开当前接口读取工作台，使用同一扩展 ID 与原本地数据库。更新原目录并重新加载扩展，再刷新本机工作台；不会复制或迁移到旧版扩展数据。新版与旧 v0.3 扩展并存时，仅新版接口读取工作台响应本机新版连接。核价读取和提交仍由工作台现有按钮触发，连接本身不查询或提交 Temu。\n'
    if instructions.is_file() and 'v1.6.48.44：支持在本机' not in instructions.read_text(encoding='utf-8'):
        instructions.write_text(instructions.read_text(encoding='utf-8') + note, encoding='utf-8')
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    return manifest

if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('extension_directory')
    parser.add_argument('--bridge')
    args = parser.parse_args()
    print(apply(args.extension_directory, args.bridge)['version'])
