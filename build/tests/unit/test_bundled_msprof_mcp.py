"""Check packaging of the Python runtime shared by cluster analysis and msprof-mcp."""

import importlib.util
from pathlib import Path

import pytest


@pytest.fixture(name='builder')
def load_builder(tmp_path, monkeypatch):
    script = Path(__file__).parents[3] / 'server/build/build.py'
    spec = importlib.util.spec_from_file_location('msprof_mcp_build', script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module, 'OUTPUT_DIR', str(tmp_path / 'output'))
    return module


@pytest.mark.parametrize('online', [True, False])
def test_copy_replaces_mixed_binary_packages_only_when_installing_dependencies(builder, tmp_path, monkeypatch, online):
    interpreter = tmp_path / 'interpreter'
    packages = interpreter / 'Lib/site-packages'
    for name in ('numpy', 'numpy.libs', 'numpy-2.3.5.dist-info', 'pandas', 'pandas-2.3.2.dist-info', 'pip'):
        (packages / name).mkdir(parents=True)
    monkeypatch.setenv('MINDSTUDIO_INSIGHT_PYTHON_INTERPRETER', str(interpreter))
    assert builder.copy_python_interpreter(install_dependencies=online) == 0
    copied = Path(builder.OUTPUT_DIR) / builder.get_gxx_type() / 'bin/python/Lib/site-packages'
    assert {path.name for path in copied.iterdir()} == (
        {'pip'} if online else {path.name for path in packages.iterdir()}
    )
    assert (packages / 'numpy').is_dir()


def test_packaged_profiler_check_uses_isolated_python_and_propagates_failure(builder, monkeypatch):
    monkeypatch.setattr(builder, 'IS_WINDOWS', True)
    monkeypatch.setattr(builder, 'IS_DARWIN', False)
    monkeypatch.setattr(builder.platform, 'machine', lambda: 'AMD64')
    commands = []
    monkeypatch.setattr(builder, 'execute_cmd', lambda cmd, cwd: commands.append(cmd) or 1)
    assert builder.verify_bundled_profiler() == 1
    assert Path(commands[0][0]) == Path(builder.OUTPUT_DIR) / 'win_mingw64/bin/python/python.exe'
    assert commands[0][1:4] == ['-I', '-B', '-c']
    assert 'msprof_mcp.server' in commands[0][4]
    assert 'read_csv' in commands[0][4]
