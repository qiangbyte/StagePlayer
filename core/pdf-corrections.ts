import {OPS,type PdfPage} from '../lib/pdfjs/pdf.min.mjs';
import {getOverride,mediaPageKey} from './page-overrides.js';

export type Correction={at:number;from:string;to:string;x:number;y:number};
export type Letter=Correction&{left:number;top:number;width:number;height:number;fallback:boolean};
type Glyph={fontChar:string;unicode:string};
type Alphabet={decode:Map<string,string>;encode:Map<string,string>};

export function corrections(path:string,index:number){
  const saved=getOverride(mediaPageKey(path,index))?.pdfCorrections;
  return Array.isArray(saved)?saved:[];
}

// PDF 子集字体的绘图字符可能在私用区。只在同一个字体内查找原字形。
async function alphabets(page:PdfPage){
  const ops=await page.getOperatorList();
  const fonts=new Map<string,Alphabet>();
  const stack:string[]=[];
  let font='';
  ops.fnArray.forEach((op,i)=>{
    const args=ops.argsArray[i];
    if(op===OPS.save)stack.push(font);
    if(op===OPS.restore)font=stack.pop()||'';
    if(op===OPS.setFont)font=String(args[0]);
    if(op!==OPS.showText||!Array.isArray(args[0]))return;
    if(!fonts.has(font))fonts.set(font,{decode:new Map(),encode:new Map()});
    const map=fonts.get(font)!;
    for(const glyph of args[0] as (Glyph|number)[]){
      if(typeof glyph==='number'||!glyph?.fontChar||!glyph.unicode||Array.from(glyph.unicode).length!==1)continue;
      map.decode.set(glyph.fontChar,glyph.unicode);
      map.encode.set(glyph.unicode,glyph.fontChar);
    }
  });
  return fonts;
}

// 仅代理本次渲染的画布。保留原变换、基线、填色和逐字推进距离，不涂白背景。
export async function prepareCorrections(page:PdfPage,ctx:CanvasRenderingContext2D,edits:Correction[],letters?:Letter[]){
  if(!letters&&!edits.length)return;
  const fonts=await alphabets(page);
  const {width:w,height:h}=ctx.canvas;
  const changes=new Map(edits.map(edit=>[edit.at,edit]));
  const original=ctx.fillText;
  let index=0;
  ctx.fillText=(raw,x,y,maxWidth?)=>{
    const at=index++;
    const edit=changes.get(at);
    const draw=(s:string)=>maxWidth==null?original.call(ctx,s,x,y):original.call(ctx,s,x,y,maxWidth);
    if(!letters&&!edit)return draw(raw);
    const id=ctx.font.match(/g_[\w]+_f\d+/)?.[0];
    const map=id?fonts.get(id):undefined;
    const from=map?.decode.get(raw)??raw;
    if(!from.trim()||Array.from(from).length!==1||/[\uE000-\uF8FF\uFFFD]/u.test(from))return draw(raw);
    const m=ctx.getTransform();
    const px=(m.a*x+m.c*y+m.e)/w,py=(m.b*x+m.d*y+m.f)/h;
    const valid=edit&&edit.from===from&&Math.abs(edit.x-px)<.002&&Math.abs(edit.y-py)<.002&&
      typeof edit.to==='string'&&Array.from(edit.to).length===1&&edit.to.trim();
    const to=valid?edit.to:from;
    const replacement=map?.encode.get(to);
    const fallback=to!==from&&!replacement;
    if(letters){
      const size=Number(ctx.font.match(/([\d.]+)px/)?.[1])||12;
      const metrics=ctx.measureText(raw);
      const width=metrics.width||size;
      const top=metrics.actualBoundingBoxAscent||size*.85;
      const bottom=Math.max(metrics.actualBoundingBoxDescent||0,size*.12);
      const corners=[new DOMPoint(x,y-top),new DOMPoint(x+width,y-top),new DOMPoint(x,y+bottom),new DOMPoint(x+width,y+bottom)].map(p=>p.matrixTransform(m));
      const xs=corners.map(p=>p.x/w),ys=corners.map(p=>p.y/h);
      letters.push({at,from,to,x:px,y:py,left:Math.min(...xs),top:Math.min(...ys),
        width:Math.max(...xs)-Math.min(...xs),height:Math.max(...ys)-Math.min(...ys),fallback});
    }
    if(to===from)return draw(raw);
    if(replacement)return draw(replacement);
    // 子集字体没有收录该字时沿用原字号和字重，限制新字宽度。
    const width=ctx.measureText(raw).width;
    ctx.save();
    try{
      ctx.font=ctx.font.replace(/(px)\s+.+$/,'$1 "Microsoft YaHei", sans-serif');
      const advance=ctx.measureText(to).width;
      original.call(ctx,to,x+Math.max(0,(width-advance)/2),y,width||advance);
    }finally{ctx.restore();}
  };
  return ()=>{ctx.fillText=original;};
}
