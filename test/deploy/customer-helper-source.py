"""Exercise the actual find argv expressions on Linux, never run root account operations."""
import ast
import json
import os
import pathlib
import subprocess
import tempfile
import types

source = pathlib.Path('tool/create-deploy-user/manage-customers.py').read_text(encoding='utf-8')
tree = ast.parse(source)
tested = []
with tempfile.TemporaryDirectory(prefix='customer-helper-argv-') as directory:
    pathlib.Path(directory, 'space and ; shell literal').write_text('fixture')
    names = {'mount': directory, 'uid': os.getuid(), 'a': types.SimpleNamespace(pw_gid=os.getgid()), 'home': directory, 'str': str}
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == 'command' and node.args and isinstance(node.args[0], ast.List):
            first = node.args[0].elts[0]
            if isinstance(first, ast.Constant) and first.value == '/usr/bin/find':
                argv = eval(compile(ast.Expression(node.args[0]), '<actual-helper-find-argv>', 'eval'), {'__builtins__': {}}, names)
                assert all('\0' not in arg for arg in argv), 'NUL must be encoded for find, never embedded in argv'
                result = subprocess.run(argv, capture_output=True, timeout=10, check=True)
                entries = result.stdout.split(b'\0')
                assert os.fsencode(directory + '/space and ; shell literal') in entries
                tested.append(node.lineno)
assert len(tested) == 2
print(json.dumps({'actualHelperFindExpressions': tested, 'pass': True, 'privilegedOperationsExecuted': False}))
