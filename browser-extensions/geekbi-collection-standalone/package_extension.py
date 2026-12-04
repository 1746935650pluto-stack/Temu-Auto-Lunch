"""Build a new standalone Chrome extension ZIP from an explicit source allowlist."""
from pathlib import Path
import argparse
import hashlib
import json
import zipfile

ROOT=Path(__file__).resolve().parent
FILES=('manifest.json','background.js','runner.js','templates.js','collector.js','page-clock.js','console.html','console.css','console.js','popup.html','popup.js','README.md')

def build(output,root=ROOT):
    root=Path(root).resolve();folder=root/'extension';output=Path(output).resolve()
    if output.suffix.lower()!='.zip':raise ValueError('Output must be a new .zip')
    contents={}
    for name in FILES:
        path=folder/name
        if path.is_symlink() or not path.resolve().is_relative_to(folder) or not path.is_file():raise ValueError('Missing or unsafe file: '+name)
        contents[name]=path.read_bytes()
    manifest=json.loads(contents['manifest.json'])
    if manifest['host_permissions']!=['https://www.geekbi.com/*','https://geekbi.com/*']:raise ValueError('Unexpected host permissions')
    if manifest['permissions']!=['storage']:raise ValueError('Unexpected API permissions')
    output.parent.mkdir(parents=True,exist_ok=True)
    with zipfile.ZipFile(output,'x',zipfile.ZIP_DEFLATED) as archive:
        for name,data in contents.items():archive.writestr(name,data)
    with zipfile.ZipFile(output) as archive:
        if archive.testzip() or set(archive.namelist())!=set(FILES):raise ValueError('Archive validation failed')
        for name,data in contents.items():
            if archive.read(name)!=data:raise ValueError('Archive content differs: '+name)
    return {'version':manifest['version'],'path':str(output),'files':len(FILES),'sha256':hashlib.sha256(output.read_bytes()).hexdigest(),'verified':True}

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--output',type=Path);args=parser.parse_args()
    version=json.loads((ROOT/'extension/manifest.json').read_text(encoding='utf-8'))['version']
    print(json.dumps(build(args.output or ROOT/'dist'/f'geekbi-collector-standalone-v{version}.zip'),ensure_ascii=False,indent=2))
