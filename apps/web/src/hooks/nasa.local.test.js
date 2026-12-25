import {unzipSync} from 'fflate';import {test, vi, expect} from 'vitest'
import {DatabaseSync} from 'node:sqlite'
import {zstdDecompressSync} from 'node:zlib'
import {writeFileSync,readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {isDeepStrictEqual as eq} from 'node:util'
import {buildApp} from '../../../server/src/host/index'
import {YgdriaClient} from '@ygdria/api-client'
import {attachmentIdsFromDocument,SYSTEM_ROOT_PLACEMENT_ID} from '@ygdria/contracts'
vi.mock('react', async original=>({...await original(),useRef:current=>({current})}))
// REQ-017、REQ-090
test.skipIf(!process.env.NASA_MODE)('NASA',async()=>{
const mode=process.env.NASA_MODE
const {useNoteTransfer}=await (mode==='old'?import('./nasaBaseline.local'):import('./useNoteTransfer'))
const dir=process.env.APPDATA+'/Ygdria/data/'
const db=new DatabaseSync(dir+'ygdria.db',{readOnly:true})
const root='bb277bd2-cda1-4abc-8052-67a629a08805'
const rows=db.prepare('WITH RECURSIVE t as (select * from placements where id=? union all select p.* from placements p join t on p.parent_placement_id=t.id) select t.id placementId,t.parent_placement_id parentPlacementId,t.position,n.* from t join notes n on t.note_id=n.id where is_protected=0 order by t.position').all(root)
const notes=new Map(), assets=new Map()
const tree=rows.map(n=>{
 const content=JSON.parse(Buffer.from(n.content_codec==='identity'?n.content_data:zstdDecompressSync(n.content_data)))
 notes.set(n.id,{id:n.id,title:n.title,content,type:n.type,createdAt:new Date(n.created_at).toISOString(),updatedAt:new Date(n.updated_at).toISOString()})
 for (const id of attachmentIdsFromDocument(content)){
 const a=db.prepare('select id,filename,content_hash contentHash,mime_type mimeType,size,storage_key storageKey from attachments where id=?').get(id)
 if(!a)continue; if(!/^attachments\/[a-f\d-]+(\.\w+)?$/i.test(a.storageKey))throw Error('missing asset '+id)
 assets.set(id,a)}
 return {placementId:n.placementId,noteId:n.id,title:n.title,parentPlacementId:n.placementId===root?null:n.parentPlacementId,position:n.position}
})
db.close()
const read=id=>new Blob([readFileSync(dir+assets.get(id).storageKey)])
let client={getNote:async id=>notes.get(id),listAttachments:async()=>({attachments:[...assets.values()]}),downloadAttachment:async id=>read(id)}
let summary,blob
vi.stubGlobal('document',{createElement:()=>({click(){}})})
vi.spyOn(URL,'createObjectURL').mockImplementation(b=>{blob=b;return 'blob:fake'})
const options={tree,client,locale:'en',session:{},unlocked:false,refreshTree(){},onImportComplete:r=>summary=r}
const exporter=mode==='legacy'?(await import('./nasaBaseline.local')).useNoteTransfer:useNoteTransfer;await exporter(options).exportPlacements([tree.find(n=>n.placementId===root)],mode==='json'?'json':mode==='html'?'html':'markdown')
console.log('exported',blob.size,notes.size,assets.size)
const snapshot=mode==='json'?JSON.parse(await blob.text()):['old','legacy'].includes(mode)?undefined:JSON.parse(new TextDecoder().decode(unzipSync(new Uint8Array(await blob.arrayBuffer()))['!!!ygdria.json']))
const snapshotImages=snapshot?.entries.reduce((n,e)=>n+collect(e.content).imgs.length,0)
const mdFiles=mode==='json'?[]:Object.entries(unzipSync(new Uint8Array(await blob.arrayBuffer()))).filter(([k])=>k.endsWith(mode==='html'?'.html':'.md'))
const md=mdFiles.map(([k,v])=>new TextDecoder().decode(v)).join('\n')
const markdownImages=(md.match(/!\[.*?\]\(|<img\b/gi)??[]).length
const app=buildApp({databaseUrl:':memory:',maintenanceIntervalMs:0,enableEtapi:false})
app.log.level='silent'
try{
const target=new YgdriaClient(await app.listen({host:'127.0.0.1',port:0}))
let transfer=useNoteTransfer({...options,client:target,tree:[]})
transfer.openImportDialog(SYSTEM_ROOT_PLACEMENT_ID)
await transfer.importNotes({currentTarget:{files:[new File([blob],mode==='json'?'tree.json':'tree.zip')]}})
console.log('summary',summary.notes,summary.attachments,summary.failed,summary.errors.slice(0,2))
const dest=await target.tree()
const order=(nodes,id)=>nodes.filter(n=>n.parentPlacementId===id).sort((a,b)=>a.position-b.position)
let badTree=0, pairs=[]
function match(a,b){if(!b||a.title!==b.title){badTree++;return} pairs.push([a.noteId,b.noteId]);let aa=order(tree,a.placementId),bb=order(dest,b.placementId);if(aa.length!==bb.length)badTree++; aa.forEach((n,i)=>match(n,bb[i]))}
match(tree.find(n=>n.placementId===root),dest.find(n=>n.title===notes.get(tree.find(n=>n.placementId===root).noteId).title))
const ids=new Map(pairs),out=(await target.listAttachments()).attachments, amap=new Map()
const sha=async blob=>'sha256:'+createHash('sha256').update(Buffer.from(await blob.arrayBuffer())).digest('hex')
for(const a of assets.values()){const b=out.find(b=>b.filename===a.filename&&b.size===a.size&&b.contentHash===a.contentHash&&!Array.from(amap.values()).includes(b.id));if(b&&await sha(read(a.id))===await sha(await target.downloadAttachment(b.id)))amap.set(a.id,b.id)}
let actualImages=0,actualLinks=0,actualExt=0,wrongTargets=0, badBody=0, linked=0,links=0,relations=0,ext=0,extOK=0,imgs=0,imgOK=0,dates=0
function collect(n,res={notes:[],ext:[],imgs:[]}){if(n?.type==='noteReference')res.notes.push(n.attrs.noteId);if(n?.type==='image')res.imgs.push(n.attrs.src);for(let m of n?.marks??[])if(m.type==='link')res.ext.push(m.attrs.href);for(let c of n?.content??[])collect(c,res);return res}
for(const [old,id] of pairs){
 let a=notes.get(old),b=await target.getNote(id)
 if(b.createdAt===a.createdAt&&b.updatedAt===a.updatedAt)dates++
 const expected=JSON.parse(JSON.stringify(a.content,(k,v)=>{if(k==='noteId')return ids.get(v)||v;if(k==='src'&&v.startsWith('/api/v1/attachments/'))return '/api/v1/attachments/'+(amap.get(v.split('/').at(-1))??v.split('/').at(-1));return v}))
 if(!eq(expected,b.content))badBody++
 const x=collect(expected),y=collect(b.content)
 for(let [key,inc] of [['notes',n=>linked+=n],['ext',n=>extOK+=n],['imgs',n=>imgOK+=n]])inc(x[key].filter((v,i)=>v===y[key][i]).length)
 actualImages+=y.imgs.length;actualLinks+=y.notes.length;actualExt+=y.ext.length;wrongTargets+=y.notes.filter(n=>!pairs.some(p=>p[1]===n)).length;links+=x.notes.length;relations+=new Set(y.notes).size;ext+=x.ext.length;imgs+=x.imgs.length
}
writeFileSync('../../artifacts/nasa-'+mode+'.json',JSON.stringify({mode,snapshotImages,markdownImages,actualImages,actualLinks,actualExt,wrongTargets,exportSize:blob.size,failed:summary.failed,badTree,matched:pairs.length,badBody,links,linked,relations,ext,extOK,imgs,imgOK,assetsMatched:amap.size,dates}))
if(!['old','legacy'].includes(mode))expect([summary.failed,badTree,pairs.length,badBody,amap.size,linked]).toEqual([0,0,401,0,assets.size,7490])
} finally {await app.close()}
},240000)




