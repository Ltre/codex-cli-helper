"""以普通用户检查已暂存脚本；不调用sudo、不安装或启停服务。"""
import hashlib,json,os,pathlib,re,subprocess

root=pathlib.Path('/opt/codex-web-monitor/.review')
assert os.getuid()!=0,'This verification deliberately runs without root'
rows=[]
for name in ['create-deploy-user.sh','delete-deploy-user.sh','cleanup-deploy-user.sh','check-deploy-user.sh','manage-services.sh']:
    p=root/name
    executable='/bin/bash' if name=='manage-services.sh' else '/bin/sh'
    result=subprocess.run([executable,'-n',str(p)],capture_output=True,text=True)
    rows.append(dict(file=name,parseExit=result.returncode,sha256=hashlib.sha256(p.read_bytes()).hexdigest(),diagnostic=result.stderr[:800]))

source=(root/'create-deploy-user.sh').read_text()
customer=source.split("<<'CODEX_USER_HELPER'\n",1)[1].split('\nCODEX_USER_HELPER\n',1)[0]+'\n'
r=subprocess.run(['/bin/bash','-n'],input=customer,capture_output=True,text=True)
policy=re.search(r"^sudo_rule='([^']+)'$",source,re.M).group(1)
policy_file=root/'sudoers.review-only';policy_file.write_text(policy+'\n')
policy_check=subprocess.run(['/usr/sbin/visudo','-cf',str(policy_file)],capture_output=True,text=True)
parser=(root/'manage-services.sh').read_text().split('trusted_dir() {',1)[0]
parser=parser.replace("[[ $(id -u) == 0 ]] || fail '需要受限 sudo/root 入口。'", ': # parser-only fixture; no privilege operations')
parser+='\nprintf "accepted\\n"\n'
parser_cases=[]
for payload,valid in [(b'prepare\n',True),(b'worker 1000\n',True),(b'proxy test.example\n',True),(b'worker 0\n',False),(b'worker 1000;id\n',False),(b'prepare extra\n',False),(b'prepare\nrestart\n',False),(b'proxy a.example;id\n',False),(b'proxy ../../etc/passwd\n',False),(b'prepare\x00\n',False),(b'prepare',False),(b'x'*300+b'\n',False)]:
    parsed=subprocess.run(['/bin/bash','-p','-c',parser],input=payload,capture_output=True,timeout=4)
    parser_cases.append(dict(case=len(parser_cases)+1,expectedAccepted=valid,exit=parsed.returncode,passExpected=(parsed.returncode==0)==valid))
negative=[]
for name,args,expected in [
    ('create-deploy-user.sh',['--dry-run'],1),
    ('delete-deploy-user.sh',['unexpected'],1),
    ('delete-deploy-user.sh',[],0),
    ('delete-deploy-user.sh',['--apply'],1),
    ('delete-deploy-user.sh',['--apply','unexpected'],1),
    ('delete-deploy-user.sh',['--identity-only'],1),
    ('manage-services.sh',['unexpected'],1),
    ('manage-services.sh',[],1),
    ('cleanup-deploy-user.sh',[],0),
    ('cleanup-deploy-user.sh',['--apply'],1),
]:
    executable='/bin/bash' if name=='manage-services.sh' else '/bin/sh'
    result=subprocess.run([executable,str(root/name),*args],input='',capture_output=True,text=True,timeout=5)
    negative.append(dict(file=name,args=args,exit=result.returncode,expected=expected,passExpected=result.returncode==expected))

helper=(root/'manage-services.sh').read_text()
units=root/'verify-units';units.mkdir(exist_ok=True)
unit_paths=[]
pattern=re.compile(r'write_managed "\$units/([^"]+)" <<\'UNIT\'\n(.*?)\nUNIT',re.S)
for name,body in pattern.findall(helper):
    # 仅供verify使用实际普通UID实例名，不安装这些文件。
    name=name.replace('@.','@1000.')
    assert re.fullmatch(r'[a-z0-9@.-]+',name)
    target=units/name;target.write_text(body+'\n');unit_paths.append(str(target))
verify=subprocess.run(['/usr/bin/systemd-analyze','--generators=no','--man=no','verify',*unit_paths],capture_output=True,text=True,timeout=20)
ok=all(x['parseExit']==0 for x in rows) and r.returncode==0 and all(x['passExpected'] for x in negative) and policy_check.returncode==0 and all(x['passExpected'] for x in parser_cases)
print(json.dumps(dict(linuxSyntax=rows,embeddedCustomerParseExit=r.returncode,unprivilegedGuards=negative,parserOnlyFixture=parser_cases,sudoPolicySyntaxExit=policy_check.returncode,sudoPolicyDiagnostic=policy_check.stderr[:800],systemdVerifyExit=verify.returncode,systemdDiagnostic=verify.stderr[:2000],scriptChecksPass=ok,rootActionsExecuted=False,servicesChanged=False)))
raise SystemExit(0 if ok and verify.returncode==0 else 1)
