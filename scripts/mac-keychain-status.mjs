// Read-only Security.framework status flags; never requests, enumerates, or reads any credential item.
import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
const code=String.raw`import ctypes,json,datetime
s=ctypes.CDLL('/System/Library/Frameworks/Security.framework/Security');c=ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
s.SecKeychainCopyDefault.argtypes=[ctypes.POINTER(ctypes.c_void_p)];s.SecKeychainCopyDefault.restype=ctypes.c_int32
s.SecKeychainGetStatus.argtypes=[ctypes.c_void_p,ctypes.POINTER(ctypes.c_uint32)];s.SecKeychainGetStatus.restype=ctypes.c_int32
c.CFRelease.argtypes=[ctypes.c_void_p]
key=ctypes.c_void_p();copy=s.SecKeychainCopyDefault(ctypes.byref(key));result={'at':datetime.datetime.now(datetime.timezone.utc).isoformat(),'copyDefaultStatus':copy,'credentialItemsRead':False,'keychainModified':False}
if copy==0:
 flags=ctypes.c_uint32();status=s.SecKeychainGetStatus(key,ctypes.byref(flags));result.update({'statusCode':status,'unlocked':bool(flags.value&1) if status==0 else None,'readableFlag':bool(flags.value&2) if status==0 else None});c.CFRelease(key)
print(json.dumps(result))
`;
const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','mac','python3 -'],{stdio:['pipe','pipe','pipe']});let out='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',()=>{});child.stdin.end(code);const exit=await new Promise(r=>child.on('close',r));if(exit===0){const value=JSON.parse(out);await writeFile('evidence/mac-keychain-status.json',JSON.stringify(value,null,2)+'\n');console.log(value);}else{console.log({exit});process.exitCode=1;}
