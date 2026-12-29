import type {Page} from 'playwright-core'
import type {ProgramItem} from '#core/program-store.js'
import assert from 'node:assert/strict'

// 无文字层的三页 / 五页 PDF，页面仅有不同宽度的色块。
function fixture(count:number,duplicate=false) {
  const objects=['<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${count} /Kids [${Array.from({length:count},(_,i)=>3+i*2+' 0 R').join(' ')}] >>`]
  for(let i=0;i<count;i++){
    const stream=`0.2 0.4 0.7 rg 10 10 ${duplicate && i===0 ? 20 : 20+((i+3)%count)*20} 50 re f\n`
    objects.push(`<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox [0 0 160 90] /Contents ${4+i*2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`)
  }
  let file='%PDF-1.4\n'
  const offsets=objects.map((obj,i)=>{
    const offset=file.length
    file+=`${i+1} 0 obj\n${obj}\nendobj\n`
    return String(offset).padStart(10,'0')+' 00000 n \n'
  })
  return file+`xref\n0 ${objects.length+1}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF\n`
}

export async function checkDocumentReview(page:Page){
  await page.route('**/review-*.pdf',route=>route.fulfill({
    contentType:'application/pdf',body:fixture(route.request().url().endsWith('old.pdf')?3:5,route.request().url().endsWith('duplicate.pdf'))
  }))
  const dialog=page.locator('.doc-review')
  const start=(repeat=false,custom=false)=>page.evaluate(async ({duplicate,custom})=>{
    const {preparePdfReplacement}=await import('/js/pdf.js')
    const {reviewReplacement}=await import('/js/program-document-review.js')
    const {replaceDocumentPages}=await import('/js/program-document.js')
    const oldPath='review-old.pdf',newPath=duplicate?'review-duplicate.pdf':'review-new.pdf'
    const items:ProgramItem[]=Array.from({length:3},(_,page)=>({id:'p'+page,name:'测试页',type:'pdf',path:oldPath,page,pages:3}))
    items.splice(1,0,{id:'v1',name:'视频一',type:'video',path:'1.mp4'},{id:'v2',name:'视频二',type:'video',path:'2.mp4'})
    items.splice(4,0,{id:'song',name:'歌曲',type:'audio',path:'3.mp3'})
    if(custom){
      const first=items[0],last=items[5]
      items[0]={...last,note:'灯光',planSec:75}
      items[3]=first
      items[5]={...first,id:'again'}
    }
    const matches=(it:ProgramItem)=>it.path===oldPath
    const candidate=await preparePdfReplacement(newPath)
    const store=localStorage.getItem('sp.pdf.paths')
    let next=0
    const review=reviewReplacement([{id:'review',name:'测试',items}],matches,{
      oldPath,newPath,newType:'pdf',newPages:candidate.pages,labels:candidate.labels,preview:candidate.preview,
      progress:{ask:fn=>fn(),file(){},stage(){}}
    }).then(plan=>{
      if(localStorage.getItem('sp.pdf.paths')!==store)throw Error('核对不应修改文稿库')
      if(!plan)return null
      const result=replaceDocumentPages(items,matches,{type:'pdf',path:newPath,pages:5,name:String},()=>String(++next),plan)
      if(custom)return result.items.map(it=>[it.id,it.page??null,it.note||'',it.planSec??null])
      return result.items.map(it=>it.type==='pdf'?it.page:it.id)
    }).finally(candidate.dispose)
    Object.assign(window,{review})
  },{duplicate:repeat,custom})
  const result=()=>page.evaluate(()=>(window as Window & {review?:Promise<unknown>}).review)
  await start()
  const growth=dialog.locator('.review-growth select')
  assert.equal(await growth.inputValue(),'keep')
  await dialog.locator('footer button').last().click()
  assert.deepEqual(await result(),[0,'v1','v2',1,'song',2])
  await start()
  await growth.selectOption('all')
  await dialog.locator('canvas').nth(2).waitFor()
  await dialog.getByRole('button',{name:'按画面查找对应页'}).click()
  await dialog.getByRole('button',{name:'画面匹配 · 放到新版第 3 页后'}).click()
  assert.equal(await dialog.locator('input').first().inputValue(),'3')
  await dialog.locator('footer button').last().click()
  assert.equal(await dialog.locator('input').last().evaluate((el:HTMLInputElement)=>el.validity.customError),true)
  await dialog.locator('input').last().fill('4')
  await dialog.locator('footer button').last().click()
  assert.deepEqual(await result(),[0,1,2,'v1','v2',3,'song',4])
  await start()
  await dialog.locator('input').first().fill('0')
  await dialog.getByText('首页前',{exact:true}).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await result(),null)
  await start(true)
  await dialog.getByRole('button',{name:'按画面查找对应页'}).click()
  await dialog.getByText(/找到 1 \/ 2 个对应位置/).waitFor()
  assert.equal(await dialog.locator('article').first().locator('.review-suggestion').count(),0)
  await dialog.locator('footer button').first().click()
  assert.equal(await result(),null)

  await start(false,true)
  const fields=dialog.locator('.custom-page input')
  await fields.first().waitFor()
  assert.equal(await fields.count(),3)
  assert.match(await dialog.locator('.review-gap').first().innerText(),/视频一 → 视频二/)
  await fields.first().fill('4-3')
  assert.equal(await fields.first().evaluate((el:HTMLInputElement)=>el.validity.valid),false)
  for(const input of await fields.all())await input.fill('0')
  await dialog.locator('footer button').last().click()
  assert.equal(await dialog.isVisible(),true)
  await fields.first().fill('4-5')
  await fields.nth(1).fill('2')
  await fields.last().fill('2')
  await dialog.locator('canvas').nth(2).waitFor()
  assert.match(await dialog.locator('.review-summary').innerText(),/重复播放 1 页次/)
  await dialog.locator('footer button').last().click()
  assert.deepEqual(await result(),[
    ['p2',3,'灯光',75],['1',4,'',null],['v1',null,'',null],['v2',null,'',null],
    ['p0',1,'',null],['song',null,'',null],['again',1,'',null]
  ])
  // 第一版加页后保留了选页，第二版再次加页且无文字层，不能回填或重排。
  await page.evaluate(async()=>{
    const {reviewReplacement}=await import('/js/program-document-review.js')
    const {replaceDocumentPages}=await import('/js/program-document.js')
    const oldPath='review-new.pdf',newPath='second.pdf'
    const rows:ProgramItem[]=[0,1,4].map(page=>({type:'pdf',name:'页',path:oldPath,page,pages:5,id:'p'+page}))
    rows.splice(1,0,{type:'video',name:'视频',path:'v',id:'v'},{type:'audio',name:'歌曲',path:'a',id:'a'})
    const matches=(it:ProgramItem)=>it.path===oldPath
    const review=reviewReplacement([{id:'second',name:'连续更新',items:rows}],matches,{
      oldPath,newPath,newType:'pdf',newPages:7,labels:async()=>Array(7).fill(''),progress:{ask:fn=>fn(),file(){},stage(){}}
    }).then(plan=>plan && replaceDocumentPages(rows,matches,{type:'pdf',path:newPath,pages:7,name:String},()=> 'extra',plan).items.map(it=>it.id))
    Object.assign(window,{review})
  })
  await dialog.locator('.review-summary').waitFor()
  await dialog.locator('footer button').last().click()
  assert.deepEqual(await result(),['p0','v','a','p1','p4'])
  console.log('Custom pages, repeated cues, metadata and validation PASS')

  await page.evaluate(async()=>{
    const {reviewReplacement}=await import('/js/program-document-review.js')
    const oldPath='earlier.pptx',newPath='later.pptx'
    const items:ProgramItem[]=Array.from({length:3},(_,page)=>({id:'slide'+page,name:'页',type:'ppt',path:oldPath,page,pages:3}))
    items.push({...items[2],id:'encore',note:'返场',planSec:42})
    items.splice(1,0,{id:'intro',name:'开场歌',type:'audio',path:'intro.mp3'})
    const api=(window as unknown as import('./browser-fixture.js').BrowserFixture).__TAURI__.core
    const invoke=api.invoke
    api.invoke=async(cmd,args)=>{
      if(cmd!=='parse_pptx')return invoke(cmd,args)
      const titles=['第一段正文','第二段正文','第三段正文']
      if('path' in args && args.path===newPath)titles.unshift('增加的封面')
      return {slide_width:160,slide_height:90,slides:titles.map(text=>({
        raster:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
        text_boxes:[{lines:[{text}]}]
      }))}
    }
    const review=reviewReplacement([{id:'ppt',name:'演出',items}],it=>it.type==='ppt',{
      oldPath,newPath,newType:'ppt',newPages:4,progress:{ask:fn=>fn(),file(){},stage(){}}
    }).then(plan=>[plan?.get(items[0])?.end,plan?.get(items.at(-1)!)?.source]).finally(()=>{api.invoke=invoke})
    Object.assign(window,{review})
  })
  await growth.selectOption('all')
  await dialog.locator('.slide-raster').nth(2).waitFor()
  assert.equal(await dialog.getByRole('spinbutton').inputValue(),'2')
  assert.equal(await dialog.getByRole('textbox').inputValue(),'4')
  await dialog.locator('footer button').last().click()
  assert.deepEqual(await result(),[2,3])
  const shift=page.evaluate(async()=>{
    const {reviewReplacement}=await import('/js/program-document-review.js')
    const {replaceDocumentPages}=await import('/js/program-document.js')
    const oldPath='earlier.pptx',newPath='later.pptx'
    const items:ProgramItem[]=Array.from({length:3},(_,page)=>({id:'n'+page,name:'页',type:'ppt',path:oldPath,page,pages:3,note:'备注'+page}))
    const plan=await reviewReplacement([{id:'solo',name:'单场',items}],()=>true,{
      oldPath,newPath,newType:'ppt',newPages:4,progress:{ask:fn=>fn(),file(){},stage(){}}
    })
    return replaceDocumentPages(items,()=>true,{type:'ppt',path:newPath,pages:4,name:String},()=> 'new',plan!).items.map(it=>it.note)
  })
  await growth.selectOption('all')
  await dialog.locator('.document-diff[open]').waitFor()
  assert.match(await dialog.locator('.document-diff summary').innerText(),/新增 1/)
  await dialog.locator('footer button').last().click()
  assert.deepEqual(await shift,['','备注0','备注1','备注2'])
  await page.evaluate(async()=>{
    const {reviewReplacement}=await import('/js/program-document-review.js')
    const {replaceDocumentPages}=await import('/js/program-document.js')
    const items:ProgramItem[]=Array.from({length:3},(_,page)=>({id:'a'+page,name:'页',type:'ppt',path:'earlier.pptx',page,pages:3}))
    items[1].chapterTitle='敬拜'
    const review=reviewReplacement([{id:'chapters',name:'目录',items}],()=>true,{
      oldPath:'earlier.pptx',newPath:'later.pptx',newType:'ppt',newPages:4,progress:{ask:fn=>fn(),file(){},stage(){}}
    }).then(plan=>plan && replaceDocumentPages(items,()=>true,{type:'ppt',path:'later.pptx',pages:4,name:String},()=> 'added',plan).items.map(it=>it.chapterTitle||''))
    Object.assign(window,{review})
  })
  assert.equal(await dialog.locator('.chapter-check input').inputValue({timeout:3500}),'3')
  assert.match(await dialog.locator('.chapter-check').innerText(),/原第 2 页[\s\S]*文字匹配/)
  await dialog.locator('footer button').last().click()
  assert.deepEqual(await result(),['','敬拜',''])
  await page.evaluate(async()=>{
    const {reviewReplacement}=await import('/js/program-document-review.js')
    const {replaceDocumentPages}=await import('/js/program-document.js')
    const path='review-old.pdf'
    const items:ProgramItem[]=Array.from({length:3},(_,page)=>({id:'c'+page,name:'页',type:'pdf',path,page,pages:3}))
    items[0].chapterTitle='开场'
    items[1].chapterTitle='敬拜'
    items[2].chapterTitle='结束'
    const review=reviewReplacement([{id:'manual',name:'手动核对',items}],()=>true,{
      oldPath:path,newPath:path,newType:'pdf',newPages:5,progress:{ask:fn=>fn(),file(){},stage(){}}
    }).then(plan=>plan && replaceDocumentPages(items,()=>true,{type:'pdf',path,pages:5,name:String},()=> 'new',plan)
      .items.map(it=>it.chapterTitle||''))
    Object.assign(window,{review})
  })
  await growth.selectOption('all')
  const markers=dialog.locator('.chapter-check input')
  await markers.nth(1).fill('4',{timeout:3000})
  await dialog.locator('footer button').last().click()
  assert.ok(await markers.nth(2).evaluate((el:HTMLInputElement)=>el.validity.customError))
  await markers.nth(2).fill('5')
  await markers.first().fill('0')
  await dialog.locator('footer button').last().click()
  assert.deepEqual(await result(),['','','','敬拜','结束'])
  console.log('Mixed full presentation and encore, standalone notes PASS')
  console.log('PDF and PPT visual review, interleaved media order and cancel PASS')
}
