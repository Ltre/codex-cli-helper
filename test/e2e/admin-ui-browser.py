"""用现有Chrome无头实例检验本地假数据；独立profile，不使用真实登录/SSH/TOTP。"""
import datetime,html,json,os,pathlib,re,subprocess,sys,time

root=pathlib.Path(__file__).resolve().parents[2]
node=root/'.local/node22/node_modules/node-win-x64/bin/node.exe'
browser=next((p for p in [pathlib.Path('C:/Program Files/Google/Chrome/Application/chrome.exe'),pathlib.Path('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')] if p.is_file()),None)
if browser is None:raise SystemExit('Preinstalled Chrome/Edge required; no browser was installed')
date=datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).strftime('%Y%m%d')
evidence=root/f'test/evidence/{date}/R01';evidence.mkdir(parents=True,exist_ok=True)
if '--ten-operations' in sys.argv:
 evidence=evidence/'ten-operations';evidence.mkdir(parents=True,exist_ok=True)
 if '--final' in sys.argv:evidence=evidence/'final';evidence.mkdir(parents=True,exist_ok=True)
if '--r01-four-fixes' in sys.argv:
 evidence=evidence/'four-fixes';evidence.mkdir(parents=True,exist_ok=True)
if '--s2-environments' in sys.argv:
 evidence=evidence/'s2-environments';evidence.mkdir(parents=True,exist_ok=True)
if '--q2-feedback' in sys.argv:
 evidence=evidence/'q-261206-2';evidence.mkdir(parents=True,exist_ok=True)
if '--admin-history' in sys.argv:
 evidence=evidence/'admin-history-hotfix';evidence.mkdir(parents=True,exist_ok=True)
session=str(time.time_ns());results=[]
cases=[('admin-empty',1440,960,['--admin-view']),('admin-accounts',1440,960,['--admin-view','--with-accounts']),('admin-mobile',390,844,['--admin-view','--with-accounts']),('admin-login-slow',1100,800,['--login','--bootstrap-delay=1200']),('client-desktop',1440,960,['--client-view']),('client-mobile',390,844,['--client-view','--files-tab']),('client-conversation-mobile',390,844,['--client-view','--conversation-tab'])]
if '--client-only' in sys.argv:cases=[c for c in cases if c[0].startswith('client-')]
if '--r01-four-fixes' in sys.argv:cases=[c for c in cases if c[0] in ('admin-accounts','client-desktop','client-mobile')]
if '--s2-environments' in sys.argv:
 cases=[c for c in cases if c[0] in ('admin-accounts','client-desktop','client-mobile')]
 cases.append(('client-auth',1100,800,['--client-view','--codex-auth']))
 cases.append(('client-auth-mobile',390,844,['--client-view','--codex-auth']))
 cases.append(('admin-terminal',1440,900,['--admin-view','--managed-terminal']))
if '--q2-feedback' in sys.argv:
 cases=[('client-desktop',1440,960,['--client-view','--q2-feedback']),('admin-terminal',1440,960,['--admin-view','--with-accounts','--managed-terminal','--q2-feedback'])]
if '--admin-history' in sys.argv:
 cases=[('admin-history',1440,960,['--admin-view','--admin-history'])]
selected=next((arg.split('=',1)[1] for arg in sys.argv if arg.startswith('--case=')),None)
if selected:
 cases=[c for c in cases if c[0]==selected]
 if not cases:raise SystemExit('Unknown browser fixture case')
for name,width,height,flags in cases:
 fixture=subprocess.Popen([str(node),'test/e2e/totp-page-fixture.mjs',*flags],cwd=root,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,encoding='utf-8',creationflags=subprocess.CREATE_NO_WINDOW)
 try:
  info=json.loads(fixture.stdout.readline());profile=root/f'.local/browser-tests/{session}/{name}';profile.mkdir(parents=True)
  screenshot=evidence/f'{name}.png'
  command=[str(node),'test/e2e/chrome-viewport.mjs',str(browser),str(profile),info['url'],str(width),str(height),str(screenshot)]
  if '--ten-operations' in sys.argv and name=='admin-accounts':command.append('--check-operations')
  if '--r01-four-fixes' in sys.argv:command.append('--check-business-audit' if name=='admin-accounts' else '--check-file-prompts')
  if '--s2-environments' in sys.argv:
   command.append({'admin-accounts':'--check-business-audit','client-desktop':'--check-client-runtime',
                   'client-mobile':'--check-file-prompts','client-auth':'--check-codex-signin','client-auth-mobile':'--check-codex-signin',
                   'admin-terminal':'--check-admin-terminal'}[name])
  if '--q2-feedback' in sys.argv:command.append('--check-q2-' + ('client' if name.startswith('client-') else 'admin'))
  if '--admin-history' in sys.argv:command.append('--check-admin-history')
  process=subprocess.run(command,cwd=root,stdin=subprocess.DEVNULL,capture_output=True,timeout=35,creationflags=subprocess.CREATE_NO_WINDOW)
  dom=process.stdout.decode('utf-8',errors='replace');match=re.search(r'data-ui-metrics="([^"]*)"',dom);metrics=json.loads(html.unescape(match.group(1))) if match else None
  flash='data-password-flash="true"' in dom
  expected='登录 Codex' if name.startswith('client-auth') else '我的文件' if name.startswith('client-') else 'TOTP动态码' if name=='admin-login-slow' else '账号与环境'
  checks={'chromeExit':process.returncode,'screenshotCreated':screenshot.is_file(),'metricsAvailable':metrics is not None,'noHorizontalOverflow':bool(metrics and metrics['scrollWidth']<=metrics['width']),'noLoginPasswordFlash':not flash if name=='admin-login-slow' else None,'expectedContent':expected in dom,'desktopControlsAligned':all(f['bottomSpread']<=2 for f in metrics['forms']) if metrics and width>=1100 else None}
  checks['requestedViewportApplied']=bool(metrics and metrics['width']==width)
  r01_checks=re.search(r'^R01_FEATURE_CHECKS=(.+)$',dom,re.M)
  if '--r01-four-fixes' in sys.argv:checks['r01FourFixes']=json.loads(r01_checks.group(1)) if r01_checks else None
  if '--s2-environments' in sys.argv:checks['s2Environments']=json.loads(r01_checks.group(1)) if r01_checks else None
  if '--q2-feedback' in sys.argv:checks['q2Feedback']=json.loads(r01_checks.group(1)) if r01_checks else None
  if '--admin-history' in sys.argv:checks['adminHistory']=json.loads(r01_checks.group(1)) if r01_checks else None
  operations=re.search(r'data-operation-checks="([^"]*)"',dom)
  if '--ten-operations' in sys.argv and name=='admin-accounts':checks['operationFeedback']=bool(operations and all(json.loads(html.unescape(operations.group(1))).values()))
  if name.startswith('client-'):
   visible=metrics.get('visiblePanels',[]) if metrics else []
   checks['expectedPanelsVisible']=len(visible)==0 if name.startswith('client-auth') else len(visible)==3 if name=='client-desktop' else len(visible)==1 and ('conversation' if name=='client-conversation-mobile' else 'files') in visible[0]
   if name=='client-desktop':checks['expectedPanelsVisible']=checks['expectedPanelsVisible'] and ['session-list' in visible[0],'conversation' in visible[1],'files' in visible[2]]==[True,True,True]
  passed=process.returncode==0 and checks['screenshotCreated'] and checks['metricsAvailable'] and checks['requestedViewportApplied'] and checks['noHorizontalOverflow'] and checks['expectedContent'] and checks['noLoginPasswordFlash'] is not False and checks['desktopControlsAligned'] is not False and checks.get('expectedPanelsVisible',True) and checks.get('operationFeedback',True)
  if '--r01-four-fixes' in sys.argv:passed=passed and bool(checks['r01FourFixes'] and all(checks['r01FourFixes'].values()))
  if '--s2-environments' in sys.argv:passed=passed and bool(checks['s2Environments'] and all(checks['s2Environments'].values()))
  if '--q2-feedback' in sys.argv:passed=passed and bool(checks['q2Feedback'] and all(checks['q2Feedback'].values()))
  if '--admin-history' in sys.argv:passed=passed and bool(checks['adminHistory'] and all(checks['adminHistory'].values()))
  result={'case':name,'width':width,'height':height,'checks':checks,'metrics':metrics,'pass':passed,'screenshot':screenshot.relative_to(root).as_posix()};results.append(result);print(json.dumps(result),flush=True)
  if process.returncode:print(process.stderr.decode('utf-8',errors='replace')[-1800:],flush=True)
 finally:
  fixture.terminate()
  try:fixture.wait(timeout=5)
  except subprocess.TimeoutExpired:fixture.kill();fixture.wait(timeout=5)
(evidence/('client-ui-browser.json' if '--client-only' in sys.argv else 'admin-ui-browser.json')).write_bytes(json.dumps({'source':'Actual preinstalled headless Chrome with local public fixture','browser':browser.name,'results':results,'realCredentialsUsed':False,'sshTunnelCreated':False},ensure_ascii=False,indent=2).encode())
raise SystemExit(0 if all(r['pass'] for r in results) else 1)
