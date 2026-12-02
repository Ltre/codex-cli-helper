"""普通Deploy运行独立测试与真实fd3激活探测；不调用sudo或修改系统服务。"""
import http.client,json,os,pathlib,socket,subprocess,time,uuid
root=pathlib.Path('/opt/codex-web-monitor')
assert os.getuid()!=0
node=root/'runtime/bin/node'
test=subprocess.run([str(node),'--test',str(root/'dist/test/core.test.js')],cwd=root,capture_output=True,text=True,timeout=45)
print(json.dumps({'kind':'node-tests','exit':test.returncode,'output':test.stdout,'diagnostic':test.stderr[:1200]}))
if test.returncode:raise SystemExit(test.returncode)
name=root/'.review'/('activation-'+uuid.uuid4().hex+'.sock')
listener=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
listener.bind(str(name));listener.listen(16)
fd=listener.detach()
if fd!=3:os.dup2(fd,3);os.close(fd)
child=None
try:
    env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','HOME':str(pathlib.Path.home()),'LISTEN_FDS':'1'}
    child=subprocess.Popen(['/bin/sh','-c','LISTEN_PID=$$; export LISTEN_PID; exec /opt/codex-web-monitor/runtime/bin/node /opt/codex-web-monitor/dist/server/entry.js manager'],cwd=root,env=env,pass_fds=(3,),stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    result=None
    for attempt in range(60):
        connection=http.client.HTTPConnection('localhost',timeout=1)
        try:
            connection.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM);connection.sock.settimeout(1);connection.sock.connect(str(name))
            connection.request('POST','/provision',body=json.dumps({'linuxUser':'root','password':'fixture-only-not-a-secret'}),headers={'content-type':'application/json'})
            response=connection.getresponse();response.read();result=response.status;break
        except (OSError,http.client.HTTPException):
            if child.poll() is not None:break
            time.sleep(.1)
        finally:connection.close()
    print(json.dumps({'kind':'socket-activation','loginUid':os.getuid(),'fd3ManagerRejectedMalformedInput':result,'pass':result==400,'sudoInvoked':False,'systemServicesChanged':False}))
    if result!=400:raise SystemExit(1)
finally:
    if child:
        child.terminate()
        try:child.wait(timeout=5)
        except subprocess.TimeoutExpired:child.kill();child.wait(timeout=5)
    os.close(3);name.unlink(missing_ok=True)
