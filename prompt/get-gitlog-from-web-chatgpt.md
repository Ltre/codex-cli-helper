
# 提示词草稿


先到项目目录右键打开bash.exe（Open Git Bash here），执行 git diff > git-diff.txt


接着到自己平时写QA问答记录的文件中，复制最近需要提交的QA问答记录到粘贴板

还有去github desktop将未提交的全部勾选，点击gitlog框里的猴子按钮以使用github copilot生成title和desc。

打开chatgpt.com，先粘贴进去，然后拖放git-diff.txt到对话框，
最后按以下结构输入内容：

```txt

附加 github copilot生成的
title: xxxxxxxxxxxxxxxxxx
desc: xxxxxxxxxxxxxxxxxxxxx
xxxxxxxxxxxxxxxxxxxxxxxxx
xxxxxxxxxxxxxxxxxxxxxxxxxx
xxxxxxxxxxxxxxxxxxxxxxxxx


再结合附件中的git diff全部差异、粘贴板中的QA问答记录、上文的最新问题( [Q-需求编号] )
________________________________


写git log title/desc，要用中文
你要仔细研读每个分段，整理原本提了什么需求，实施工程中遇到什么问题，后来怎么解决的，到验收的时候，又有什么新问题
最后写标题一定要涵盖方方面面，标题的最后凸出还没解决什么问题
desc总字数不要超过3000

（最后要用canvas可编辑形式，分别输出你整理好的title和desc）

```

