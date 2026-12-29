import {parts,type Part} from './service-plan.js';

const aliases:Record<string,RegExp>={
  worship:/伴奏|献诗|敬拜|赞美|诗歌|詩歌|献唱|獻唱|worship/i,creed:/信经|信經|欢迎新人|歡迎新人|creed/i,
  sermon:/讲员|讲题|讲义|讲道|講道|信息分享|证道|證道|讲章|講章|sermon/i,offering:/奉献|奉獻|offering/i,
  notice:/活动|活動|家事|周报|週報|会讯|會訊|通告|通知|报告|報告|公告|notice/i,prayer:/主祷文|主禱文|prayer/i
};
export function suggestPart(relative:string,parts:Part[],type:string){
  const names=relative.normalize('NFKC').replace(/\s/g,'').split('/').reverse();
  for(const [index,name] of names.entries()){
    const matches=parts.filter(([key,title])=>name.includes(title)||aliases[key]?.test(name));
    if(matches.length===1)return {part:matches[0][0],reason:index===0?'文件名':'子文件夹'};
    if(matches.length>1)return {part:'',reason:'多个环节匹配'};
  }
  const fallback=type==='audio'?'worship':type==='ppt'?'sermon':'notice';
  return {part:parts.some(([id])=>id===fallback)?fallback:'',reason:'按格式预选'};
}

function parseMeeting(raw:string){
  const name=raw.normalize('NFKC').replace(/\s/g,'');
  const m=name.match(/(?:^|\D)(20\d{2})(?:[年._-](\d{1,2})[月._-](\d{1,2})|(\d{2})(\d{2}))(?!\d)/);
  let date='';
  if(m){
    const day=m[1]+'-'+(m[2]||m[4]).padStart(2,'0')+'-'+(m[3]||m[5]).padStart(2,'0');
    const d=new Date(day+'T00:00:00Z');
    if(!isNaN(+d)&&d.toISOString().startsWith(day))date=day;
  }
  const kind=/安息日|周六|星期六/.test(name)?'sabbath':/主日(?!学|學)|周日|周天|礼拜日|星期[日天]/.test(name)?'sunday':'';
  const shared=/(?:[一二三四1-4]堂?[、和及+&与]第?[一二三四1-4]堂|[一二三四]堂?[一二三四]堂|共用|通用|共享)/.test(name);
  const n=shared?'':name.match(/([一二三四]|(?<!\d)[1-4])堂/)?.[1];
  const session=n?'第'+('一二三四'[Number(n)-1]||n)+'堂':shared?'':name.match(/上午场|下午场|晚场/)?.[0]||'';
  return {date,kind,session,shared};
}
export function meetingInfo(raw:string){
  const {date,kind,session}=parseMeeting(raw);
  return {date,kind,session};
}
// 文件名优先，逐级向上补全场次，避免目录和文件名拼出错误日期。
function pathInfo(relative:string){
  const info={date:'',kind:'',session:''};
  let sessionResolved=false;
  for(const segment of relative.split('/').reverse()){
    const next=parseMeeting(segment);
    info.date ||= next.date;
    info.kind ||= next.kind;
    // 共用标记只阻止继承上级堂次，日期和聚会类型仍由上级补齐。
    if(!sessionResolved&&(next.shared||next.session)){
      info.session=next.session;
      sessionResolved=true;
    }
  }
  return info;
}

export function referenceReason(relative:string){
  if(/字幕|直播|绿幕|綠幕|提词版/.test(relative)&&/\.pptx?$/i.test(relative))return '字幕或直播参考版';
  if(/(?:^|\/)(?:备份|旧版|归档|历史版本|backup)(?:\/|$)|(?:草稿|作废|废稿|旧版|备份)\)?\.\w+$/i.test(relative.normalize('NFKC')))return '备份或草稿';
  return '';
}

export function caution(relative:string,kind:string,date:string,session:string,mixedSessions=false){
  if(!kind)return '';
  const reason=referenceReason(relative);
  if(reason)return reason;
  const info=pathInfo(relative);
  if(info.kind&&['sunday','sabbath'].includes(kind)&&info.kind!==kind)return '聚会类型不同';
  if(!date&&info.date)return '请选择日期';
  if(date&&info.date&&info.date!==date)return '日期不同';
  if(mixedSessions&&!session&&info.session)return '请选择堂次';
  if(session&&info.session&&info.session!==(meetingInfo(session).session||session))return '堂次不同';
  return '';
}

export function contentPart(pages:string[][],hasArtist:boolean){
  const intro=pages.slice(0,2).flat().slice(0,5).join(' ').replace(/\s/g,'');
  if(/主祷文|我们在天上的父/.test(intro))return 'prayer';
  if(/使徒信经|我信上帝[，,]?全能的父/.test(intro))return 'creed';
  if(/教会通知|家事报告|本周通知|聚会安排|活动预告|本周家事|教会周报|教會週報/.test(intro))return 'notice';
  if(/乐意奉献|奉献方式|奉献二维码/.test(intro))return 'offering';
  if(/证道题目|讲道题目|讲员[：:]|讲题[：:]|讲道经文|证道经文|讲道大纲|讲道主题|证道主题/.test(intro))return 'sermon';
  if(hasArtist&&pages.length>1)return 'worship';
  return '';
}

// 文件夹名称优先。文件名出现多个日期或堂次时不代选。
export function inferMeeting(folder:string,paths:string[]){
  const root=meetingInfo(folder);
  const files=paths.filter(path=>!referenceReason(path)).map(pathInfo);
  function options(key:keyof typeof root){
    return [...new Set([root[key],...files.map(f=>f[key])].filter(Boolean))].sort();
  }
  function pick(key:keyof typeof root){
    const values=new Set(files.map(f=>f[key]).filter(Boolean));
    return root[key]||(values.size===1?[...values][0]:'');
  }
  return {kind:pick('kind'),date:pick('date'),session:pick('session'),
    dates:options('date'),sessions:options('session'),kinds:options('kind')};
}

// 不沿用上一场的类型。目录没有日期或星期时，根据独立的聚会环节判断。
export function directoryKind(folder:string,paths:string[],meeting:ReturnType<typeof inferMeeting>,preferred:string){
  const explicit=meetingInfo(folder).kind;
  if(explicit)return explicit;
  if(/晚会|年会|演出|音乐会|汇演|颁奖|联欢/.test(folder))return '';
  if(meeting.kind)return meeting.kind;
  const keys=new Set<string>();
  for(const path of paths){
    if(referenceReason(path))continue;
    const result=suggestPart(path,parts,'');
    if(result.part&&result.reason!=='按格式预选'&&result.part!=='notice')keys.add(result.part);
  }
  const service=meeting.kinds.length||keys.size>=2||/聚会|崇拜|礼拜|敬拜/.test(folder)
    ||paths.some(p=>!referenceReason(p)&&/敬拜.*\.pptx?$/i.test(p));
  if(!service)return '';
  if(meeting.date){
    const weekday=new Date(meeting.date+'T00:00:00Z').getUTCDay();
    if(weekday===6)return 'sabbath';
    if(weekday===0)return 'sunday';
  }
  return preferred||'sunday';
}
