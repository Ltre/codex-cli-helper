请只读复核当前账号准备脚本：create-deploy-user.sh（含内嵌create-user）、delete-deploy-user.sh及受限入口源码manage-services.sh；先读同目录README。

本次目标只是准备Deploy账号、发布目录和限定sudo，不是部署应用。不要把Gateway/Worker/Node/业务单元/站点不存在当缺陷，也不要以低权限读不了root-only文件或写不了root所有的仓库日志当脚本失败。

可以sh -n/bash -n及对临时副本visudo -cf；不要执行/source创建、删除、helper或服务动作，不安装工具。

重点：参数拒绝/注入、固定账号路径、无eval/任意Shell/sudo ALL；root文件不可由Deploy替换；HOME_MODE0700及身份/组/Shell/HOME后置校验；两字段共享输入deadline；删除没有内部绕过参数、先检查真实HOME/进程及归属再原子归档，不-r/-f强删用户、不递归删文件。未来部署入口只审查限定root边界，不要求现在运行其业务动作。

创建脚本还须核对：两个源文件及全部父目录root所有且不可被非root写入；服务源码复制到root私有临时文件后，对同一副本校验并安装；helper/sudoers先在目标同目录设最终属主权限，再原子重命名；失败只清尚未发布临时文件并报告阶段，不宣称全量回滚、不自动删账号/数据。普通目录源码被拒绝是安全前置，不是缺业务权限。

分别列源码问题与环境未准备项，报告行号、触发条件、最小修改及真实执行结果；没做root创建/删除就标NOT_RUN。不要输出密码、Token、私钥或SSH连接信息。
