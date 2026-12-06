import type { DuolaWorkDatabase } from './db.js';

export function searchTerms(value: unknown): string[] {
  const terms: string[]=[];
  for(const segment of String(value??'').trim().slice(0,256).split(/(\p{Script=Han}+)/u)) {
    if(/^\p{Script=Han}+$/u.test(segment))terms.push(segment);
    else terms.push(...(segment.match(/[\p{L}\p{N}_]+/gu)??[]));
  }
  return [...new Set(terms)].slice(0,32);
}

export function migrateThreadSearch(db:DuolaWorkDatabase) {
  const rebuild=db.getSetting('search.fts-version',0)<3;
  db.inTransaction(()=>{
    db.sqlite.exec(`CREATE TABLE IF NOT EXISTS v2_archives(
      id TEXT PRIMARY KEY,source_key TEXT NOT NULL UNIQUE,project_id TEXT NOT NULL,title TEXT NOT NULL,
      source_json TEXT NOT NULL DEFAULT '{}',created_at TEXT NOT NULL,imported_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_archive_messages(id TEXT PRIMARY KEY,
      archive_id TEXT NOT NULL REFERENCES v2_archives(id) ON DELETE CASCADE,seq INTEGER NOT NULL,
      author TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(archive_id,seq));`);
    for(const archive of [false,true]) {
      const messages=archive?'v2_archive_messages':'v2_thread_messages';
      const parent=archive?'v2_archives':'v2_threads';const foreign=archive?'archive_id':'thread_id';
      const prefix=archive?'v2_archive_fts':'v2_fts';const fts=messages+'_fts';const cjk=messages+'_cjk';
      if(rebuild)db.sqlite.exec(['insert','delete','update','title'].map(event=>'DROP TRIGGER IF EXISTS '+prefix+'_'+event+';').join(''));
      db.sqlite.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${fts} USING fts5(message_id UNINDEXED,${foreign} UNINDEXED,thread_title,body,tokenize='unicode61');
        CREATE VIRTUAL TABLE IF NOT EXISTS ${cjk} USING fts5(thread_title,body,tokenize='trigram');
        CREATE TRIGGER IF NOT EXISTS ${prefix}_insert AFTER INSERT ON ${messages} BEGIN
          INSERT INTO ${fts}(rowid,message_id,${foreign},thread_title,body) VALUES(NEW.rowid,NEW.id,NEW.${foreign},(SELECT title FROM ${parent} WHERE id=NEW.${foreign}),NEW.body);
          INSERT INTO ${cjk}(rowid,thread_title,body) VALUES(NEW.rowid,(SELECT title FROM ${parent} WHERE id=NEW.${foreign}),NEW.body);
        END;
        CREATE TRIGGER IF NOT EXISTS ${prefix}_delete AFTER DELETE ON ${messages} BEGIN
          DELETE FROM ${fts} WHERE rowid=OLD.rowid;DELETE FROM ${cjk} WHERE rowid=OLD.rowid;
        END;
        CREATE TRIGGER IF NOT EXISTS ${prefix}_update AFTER UPDATE OF body,${foreign} ON ${messages}
        WHEN OLD.body!=NEW.body OR OLD.${foreign}!=NEW.${foreign} BEGIN
          DELETE FROM ${fts} WHERE rowid=OLD.rowid;DELETE FROM ${cjk} WHERE rowid=OLD.rowid;
          INSERT INTO ${fts}(rowid,message_id,${foreign},thread_title,body) VALUES(NEW.rowid,NEW.id,NEW.${foreign},(SELECT title FROM ${parent} WHERE id=NEW.${foreign}),NEW.body);
          INSERT INTO ${cjk}(rowid,thread_title,body) VALUES(NEW.rowid,(SELECT title FROM ${parent} WHERE id=NEW.${foreign}),NEW.body);
        END;
        CREATE TRIGGER IF NOT EXISTS ${prefix}_title AFTER UPDATE OF title ON ${parent} WHEN OLD.title!=NEW.title BEGIN
          UPDATE ${fts} SET thread_title=NEW.title WHERE rowid IN(SELECT rowid FROM ${messages} WHERE ${foreign}=NEW.id);
          UPDATE ${cjk} SET thread_title=NEW.title WHERE rowid IN(SELECT rowid FROM ${messages} WHERE ${foreign}=NEW.id);
        END;`);
      if(rebuild)db.sqlite.exec(`DELETE FROM ${fts};DELETE FROM ${cjk};
        INSERT INTO ${fts}(rowid,message_id,${foreign},thread_title,body) SELECT m.rowid,m.id,m.${foreign},t.title,m.body FROM ${messages} m JOIN ${parent} t ON t.id=m.${foreign};
        INSERT INTO ${cjk}(rowid,thread_title,body) SELECT m.rowid,t.title,m.body FROM ${messages} m JOIN ${parent} t ON t.id=m.${foreign};`);
    }
    if(rebuild)db.setSetting('search.fts-version',3);
  });
}

export type SearchHit = {threadId:string;messageId:string|null;title:string;kind:'thread'|'archive';seq:number;excerpt:string;[key:string]:unknown};
export class ThreadSearch {
  constructor(private readonly db: DuolaWorkDatabase) {}
  search(input: { query?: unknown; projectId?: unknown; limit?: unknown }):{results:SearchHit[]} {
    const terms = searchTerms(input.query);
    if (!terms.length) return { results: [] };
    const limit = Math.max(1, Math.min(50, Math.trunc(Number(input.limit)) || 20));
    const project = typeof input.projectId === 'string' && input.projectId ? input.projectId : null;
    const han=terms.filter(term=>/\p{Script=Han}/u.test(term));
    const longHan=han.filter(term=>[...term].length>=3);
    const read=(archive:boolean)=>{
      const messages=archive?'v2_archive_messages':'v2_thread_messages';const parent=archive?'v2_archives':'v2_threads';const foreign=archive?'archive_id':'thread_id';
      const fts=messages+(han.length?'_cjk':'_fts');const indexed=!han.length||longHan.length>0;
      const clauses:string[]=[];const args:(string|number|null)[]=[];
      if(indexed){clauses.push(fts+' MATCH ?');args.push((han.length?longHan:terms).map(term=>'"'+term.replaceAll('"','""')+'"'+(han.length?'':'*')).join(' AND '));}
      // Trigram FTS handles Chinese substrings. Two-character queries use a
      // bounded native SQLite scan because FTS5 trigrams require three characters.
      if(han.length)for(const term of terms){clauses.push("instr(lower(m.body||' '||t.title),lower(?))>0");args.push(term);}
      clauses.push('(? IS NULL OR t.project_id=?)');args.push(project,project,limit);
      return this.db.sqlite.prepare(`SELECT m.id AS messageId,m.${foreign} AS threadId,m.seq,t.title,t.project_id AS projectId,
        m.body,${archive?'m.author':'m.author_kind'} AS author,m.created_at AS createdAt,${indexed?'bm25('+fts+')':'0'} AS rank,${archive?"'archive'":"CASE WHEN t.status='archived' THEN 'archive' ELSE 'thread' END"} AS kind
        FROM ${indexed?fts+' JOIN '+messages+' m ON m.rowid='+fts+'.rowid':messages+' m'} JOIN ${parent} t ON t.id=m.${foreign}
        WHERE ${clauses.join(' AND ')} ORDER BY rank LIMIT ?`).all(...args);
    };
    const live=read(false);const archives=read(true);
    const titles=this.db.sqlite.prepare(`SELECT NULL AS messageId,id AS threadId,0 AS seq,title,project_id AS projectId,
      '' AS body,'' AS author,created_at AS createdAt,-100 AS rank,CASE WHEN status='archived' THEN 'archive' ELSE 'thread' END AS kind FROM v2_threads
      WHERE instr(lower(title),lower(?))>0 AND (? IS NULL OR project_id=?) ORDER BY updated_at DESC LIMIT ?`)
      .all(String(input.query).trim().slice(0,256),project,project,limit);
    const results = [...titles, ...live, ...archives].sort((a,b) => Number(a.rank)-Number(b.rank)).slice(0,limit).map(row => {
      const { body, rank: _rank, ...rest } = row;
      const text = String(body);const lower = text.toLowerCase();
      const positions = terms.map(term=>lower.indexOf(term.toLowerCase())).filter(index=>index>=0);
      const start = Math.max(0, (positions.length ? Math.min(...positions) : 0)-80);
      return { ...rest, excerpt: (start ? '…' : '')+text.slice(start,start+500)+(text.length>start+500?'…':'') };
    });
    return { results:results as SearchHit[] };
  }
  archive(id: string) {
    const row = this.db.sqlite.prepare('SELECT * FROM v2_archives WHERE id=?').get(id);
    if (!row) {
      const thread=this.db.sqlite.prepare("SELECT id,title FROM v2_threads WHERE id=? AND status='archived'").get(id);if(!thread)return null;
      return {archive:{id:thread.id,name:thread.title},readOnly:true,note:'历史对话',messages:this.db.sqlite.prepare(`SELECT m.id,m.seq,coalesce(a.name,m.author_kind) AS authorName,m.body,m.created_at AS createdAt
        FROM v2_thread_messages m LEFT JOIN v2_members a ON a.id=m.author_id WHERE m.thread_id=? ORDER BY m.seq`).all(id)};
    }
    return { archive: { id: row.id, name: row.title }, readOnly: true, note: 'T3 导入历史', messages:
      this.db.sqlite.prepare('SELECT id,seq,author AS authorName,body,created_at AS createdAt FROM v2_archive_messages WHERE archive_id=? ORDER BY seq').all(id) };
  }
}
