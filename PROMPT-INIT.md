
【旧】问：

	当前目录PROMPT框架，用于开发。

	项目开发之前会先在网页版GPT把需求和技术规范聊清楚，并输出 [完整系统需求与技术规范文档](`prompt/idea/master/系统完整需求与技术规范-v1.0.md`)。还会把网页版GPT上的QA问答记录以及相关产物保存到`prompt/idea/master/source/`目录。
	
	项目立项前的工作流：
		网页版ChatGPT上把需求和技术点聊清楚后，会把整个聊天问答内容保存到 `prompt/idea/master/source/QA-init.md`，再将此md贴回原网页聊天框，并输入提示词"以上QA问答已整理到一个文件，你先出完整需求与技术规范的核对清单给我，之后我确认没问题再出完整需求和技术规范文档"。并经过多次核对确认、补充、纠正、否决等交互，中间可能会有一些讨论产物，会保存到 `prompt/idea/master/source/` 目录中，而最终的文档则保存为：[完整系统需求与技术规范文档](`prompt/idea/master/系统完整需求与技术规范-v1.0.md`)。


	目录框架：
		- README.md  (项目说明，及引导AI Agent读取AGENTS.md)
		- AGENTS.md  
		- dist/  (构建产物)
		- test/  (存放测试脚本或相关文件)
		- tool/  (存放实用工具)
		- doc/ 
			- repository-context.md
			- acceptance/
				- 20261201-这是一个变更的验收示例，名称你来定.md
				- ReadMe.md
			- dev-log/
				- dev-20261201（示例）.md
			- dev-progress/
				- acceptance.md
				- R01（示例）.md
				- ReadMe.md
				- status.md
			- tickets/
				- 202611/
					- [已处理]0001-双站开发工作台模块加载失败（示例）.md
					- ReadMe.md
		- prompt/
			- QA-log
				QA-20261201.clog （示例：当天的）
			- routemap/
				- 系统名称待填写-多轮开发总计划-v1.0.md
				- 系统名称待填写-聊天溯源与引用说明-v1.0.md
				- 系统名称待填写-需求覆盖与验收矩阵-v1.0.md
				- 系统名称待填写-逐轮任务卡-v1.0.md
				- 系统名称待填写-逐轮任务卡-下篇-v1.0.md
				- change-requests/  （保存需求变更、计划变更）
					- 20261201-这个一个变更示例，名称你来定.md
			- idea/
				- master/
					- 系统完整需求与技术规范-v1.0.md
					- source/
						- QA-init.md
						- 其它原始QA问答产物
					

	该框架中残留一些具体业务的内容，你把具体相关的内容改成待填写的占位符形式，方便别的AI Agent理解和实施填入。

	AGENTS.md和README.md基本已经是完整的，你只需要找出其中有没有错别字、引用位置错误等小问题。

	git相关的原则也在AGENTS.md中，不过现有的git规则是在本地Agent(如codex)是要求禁止擅自提交、暂存、推送代码，但没有对于网页版ChatGPT的git要求。对于网页版ChatGPT，只要指定了专门的分支，并且连接了指定的github仓库并确认已授权给chatgpt，那就要及时提交并推送代码到指定的分支，不要一个文件一个提交，而是按功能、模块、调整、修复有机地将几个文件作为一组进行提交。Chatgpt网页版除了在git工作方式与本地Agent不同以外，其它规则和偏好都和本地Agent保持一致。

	等你替换好了，我再验收这个PROMPT框架的通用性及工程执行完备性如何。

	先别急着回答问题和处理文件，先把以上提问内容整理通顺，不要大幅度改变上文结构。