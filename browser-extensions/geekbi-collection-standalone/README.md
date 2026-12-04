# 极鲸云采集 Chrome 独立插件

本目录是单独制作的插件项目，原版工作台及采集助手均不修改。

- 安装目录：`extension`（包含 manifest.json）。
- 使用说明：[extension/README.md](extension/README.md)。
- 打包：`python package_extension.py`，生成 `dist/geekbi-collector-standalone-v1.0.0.zip`。
- 验证：`node --test-isolation=none --test tests/test_console.js tests/test_geekbi_collection.js tests/test_geekbi_templates.js`；`python -m unittest discover -s tests -p test_package.py`。

运行插件本身不需要 Python 或 Node；这些命令只用于开发和打包。原版与独立版的历史分别保存。
