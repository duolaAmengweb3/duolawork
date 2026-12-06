import {useEffect,useState} from 'react';
import {MessageSquare,Archive,Search} from 'lucide-react';
import {useI18n} from './lib/i18n.js';
type Hit={threadId:string;messageId:string|null;title:string;kind:'thread'|'archive';excerpt:string};
export default function ThreadSearchResults({query,onOpen}:{query:string;onOpen:(hit:Hit)=>void}){
 const{L}=useI18n();const[hits,setHits]=useState<Hit[]>([]);const[loading,setLoading]=useState(false);const[error,setError]=useState('');
 useEffect(()=>{const controller=new AbortController();let alive=true;setHits([]);setError('');setLoading(true);
  const timer=setTimeout(()=>{void fetch('/api/v2/thread-search?q='+encodeURIComponent(query)+'&limit=50',{signal:controller.signal}).then(async response=>{
   const result=await response.json();if(!response.ok)throw Error(result.message||result.error);return result.results as Hit[];
  }).then(rows=>{if(!alive)return;const best=new Map<string,Hit>();for(const hit of rows){const key=hit.kind+hit.threadId;const previous=best.get(key);if(!previous||!previous.messageId)best.set(key,hit);}setHits([...best.values()]);})
   .catch(error=>{if(alive&&error.name!=='AbortError')setError(error.message);}).finally(()=>{if(alive)setLoading(false);});},180);
  return()=>{alive=false;clearTimeout(timer);controller.abort();};
 },[query]);
 return<section className="thread-search-results" aria-label={L('历史搜索结果','History search results')} aria-busy={loading}>
  <p className="thread-search-caption">{loading?L('正在搜索…','Searching…'):L('对话与历史记录','Conversations and history')}</p>
  {error?<p role="alert" className="sidebar-empty">{error}</p>:hits.map(hit=><button type="button" key={hit.kind+hit.threadId} className="thread-search-hit" onClick={()=>onOpen(hit)}>
   {hit.kind==='archive'?<Archive size={14}/>:<MessageSquare size={14}/>}<span><strong>{hit.title}</strong><small>{hit.excerpt||L('打开对话','Open conversation')}</small>{hit.kind==='archive'&&<em>{L('只读归档','Read-only archive')}</em>}</span>
  </button>)}
  {!loading&&!error&&!hits.length&&<div className="sidebar-empty"><Search size={20}/><p>{L('没有找到相关记录','No matching history')}</p><small>{L('试试消息中的关键词','Try a keyword from a message')}</small></div>}
 </section>;
}
