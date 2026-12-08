# 简化称呼相对文件/目录路径，以便对应到真实文件/目录路径

## 生成文件的保存路径

生成文件时，如果用户没有特别指定完整路径，那就基于服务器目录 `~/mydir/codex/upload` 目录保存，以后如果我说要保存的路径没有 `~` 或 `/` 开头，那就默认基于 `~/mydir/codex/upload` 目录拼接成真实目录去保存。例如，我说要保存到 `aaa` 目录，你就要理解成保存到 `~/mydir/codex/upload/aaa` 目录；再例如，我说要保存到 `aaa/bbb` 目录，那就其实是保存到 `~/mydir/codex/upload/aaa/bbb` 目录。

## 读取文件的来源路径

提取或读取文件，如果用户没有特别指定完整路径，那就基于服务器目录 `~/mydir/codex/upload` 目录提取或读取，以后如果我说要读取或提取的路径没有 `~` 或 `/` 开头，那就默认基于 `~/mydir/codex/upload` 目录拼接成真实路径去提取或读取。例如，我说要查看 `aaa` 目录内的列表，你就要理解成查看 `~/mydir/codex/upload/aaa` 目录内的列表；再例如，我说要下载 `aaa/bbb/i.txt` 文件，那就其实是从 `~/mydir/codex/upload/aaa/bbb/i.txt` 下载。

## 上传文件保存路径

上传文件，如果用户没有特别指定完整路径，那就基于服务器目录 `~/mydir/codex/upload` 目录及用户提供的不完整路径组合，以后如果我说要读取或提取的路径没有 `~` 或 `/` 开头，那就默认上传位置基于 `~/mydir/codex/upload` 目录拼接成真实路径。例如，我说要上传到 `aaa` 目录，你就要理解成上传到 `~/mydir/codex/upload/aaa` 目录；再例如，我说要上传并保存为 `aaa/bbb/i.txt` 文件，那就其实是上传到并保存为 `~/mydir/codex/upload/aaa/bbb/i.txt`文件 。
