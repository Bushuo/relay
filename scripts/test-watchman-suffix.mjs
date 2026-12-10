// Compare portable suffix globs against Watchman's scalar suffix semantics.
// Works with distro 4.9 and current Watchman; includes live subscriptions.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createConnection} from 'node:net';
import {mkdtempSync,mkdirSync,writeFileSync,unlinkSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
const root=realpathSync(mkdtempSync(join(tmpdir(),'relay-suffix-test-')));
const extensions=['res','js','jsx','ts','tsx','graphql','gql'];
const scalar=['anyof',...extensions.map(suffix=>['suffix',suffix])];
const portable=['anyof',...extensions.map(suffix=>['match','*.'+[...suffix].map(c=>'['+c+c.toUpperCase()+']').join(''),'basename',{includedotfiles:true,noescape:false}])];
const selection=filter=>['allof',['type','f'],['dirname','src'],filter,
 ['not',['allof',['match','src/excluded/**','wholename',{includedotfiles:true}],['not',['name','src/excluded/keep.RES','wholename']]]]];
function cli(command){
 const result=spawnSync('watchman',['--no-pretty','-j'],{input:JSON.stringify(command)+'\n',encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);const output=JSON.parse(result.stdout);assert(!output.error,output.error);return output;
}
function write(name){const path=join(root,name);mkdirSync(dirname(path),{recursive:true});writeFileSync(path,'fixture');}
const accepted=['src/a.res','src/upper.RES','src/.hidden.rEs','src/nested/a.TsX','src/unicode-한글.JSX','src/end-newline\n.GQL','src/.graphql','src/excluded/keep.RES'];
const rejected=['src/notres','src/a.res.txt','src/a.RES\n','src/a.tsx.bak','src/excluded/a.res','src/excluded/.hidden.RES','other/a.res'];
for(const name of [...accepted,...rejected])write(name);
writeFileSync(join(root,'.watchmanconfig'),'{}\n');
const subscribers=[];
let deadline;
try{
 const watch=cli(['watch-project',root]);assert.equal(watch.watch,root);
 const query=expression=>cli(['query',root,{expression,fields:['name']}]).files.sort();
 assert.deepEqual(query(selection(scalar)),accepted.toSorted());
 assert.deepEqual(query(selection(portable)),accepted.toSorted());
 console.log('PASS scalar suffix equivalence: mixed case, hidden/unicode/newline names, directories, exclusions and reinclusion');
 const events=new Map();let resolveDone,rejectDone;
 const done=new Promise((resolve,reject)=>{resolveDone=resolve;rejectDone=reject;});
 let editing=false;
 const added='src/.added.rEs',removed='src/upper.RES',ignored='src/excluded/new.RES';
 function check(){
  if(!editing && subscribers.length===2 && [...events.values()].every(s=>s.initial)){
   editing=true;write(added);write(ignored);unlinkSync(join(root,removed));
  }
  if(editing && [...events.values()].every(s=>s.added&&s.removed))resolveDone();
 }
 for(const [name,expression] of [['scalar',selection(scalar)],['portable',selection(portable)]]){
  const state={initial:false,added:false,removed:false};events.set(name,state);
  // Use Watchman's JSON socket protocol directly: old CLI persistent stdout
  // can be block-buffered when piped, unlike daemon subscription delivery.
  const socket=createConnection(cli(['get-sockname']).sockname);subscribers.push(socket);
  let pending='';
  socket.on('error',rejectDone);
  socket.on('data',data=>{
   pending+=data;
   let end;
   while((end=pending.indexOf('\n'))!==-1){
    const line=pending.slice(0,end);pending=pending.slice(end+1);if(!line.trim())continue;
    try{
     const event=JSON.parse(line);assert(!event.error,event.error);
     if(event.subscription){
      if(!state.initial){assert.deepEqual(event.files.filter(f=>f.exists).map(f=>f.name).sort(),accepted.toSorted());state.initial=true;}
      else for(const file of event.files){assert.notEqual(file.name,ignored);if(file.name===added&&file.exists)state.added=true;if(file.name===removed&&!file.exists)state.removed=true;}
      check();
     }
    }catch(error){rejectDone(error);}
   }
  });
  socket.on('connect',()=>socket.write(JSON.stringify(['subscribe',root,name,{expression,fields:['name','exists']}])+'\n'));
 }
 deadline=setTimeout(()=>rejectDone(new Error('subscription timeout: '+JSON.stringify([...events]))),30000);
 await done;
 assert.deepEqual(query(selection(scalar)),[...accepted.filter(name=>name!==removed),added].toSorted());
 assert.deepEqual(query(selection(portable)),[...accepted.filter(name=>name!==removed),added].toSorted());
 console.log('PASS scalar/portable subscriptions: mixed-case hidden create, delete, excluded create, subsequent query');
 console.log(JSON.stringify({version:cli(['version']).version,status:'passed'}));
}finally{
 clearTimeout(deadline);for(const socket of subscribers)socket.destroy();cli(['watch-del',root]);
}
