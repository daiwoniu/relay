import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { initializeNewsMetadataSchema,initializeNewsShardSchema } from './news-repository-core.js';
import type { NewsDatabase } from './news-storage-driver.js';
type Kind='metadata'|'month';
export type NewsMigration='initial'|'snapshots'|null;
const journal=`CREATE TABLE _relay_news_migrations(version INTEGER PRIMARY KEY,kind TEXT NOT NULL,script_digest TEXT NOT NULL,schema_digest TEXT NOT NULL,completed_at INTEGER NOT NULL)`;
// Version 1 metadata was shipped before news_snapshots existed. Keep its digest immutable.
const metadataV1ScriptDigest='46e109188622ff5e441b80d419d206b9af4050d19eb8469914d8384029daf391';
function script(kind:Kind){
  const statements:string[]=[];
  const collector={exec:(sql:string)=>statements.push(sql),prepare:()=>({bind:()=>{},step:()=>false,getAsObject:()=>({}),free:()=>{}})} as unknown as NewsDatabase;
  (kind==='metadata'?initializeNewsMetadataSchema:initializeNewsShardSchema)(collector);
  return createHash('sha256').update(JSON.stringify({version:kind==='metadata'?2:1,kind,journal,statements})).digest('hex');
}
const digest=(db:DatabaseSync)=>createHash('sha256').update(JSON.stringify(db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all())).digest('hex');
export function newsMigrationRequired(db:DatabaseSync,kind:Kind,initialize:boolean):NewsMigration{
  const exists=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_relay_news_migrations'").get();
  if(!exists){if(!initialize)throw Error('NEWS_MIGRATION_REQUIRED');return 'initial';}
  const rows=db.prepare('SELECT * FROM _relay_news_migrations ORDER BY version LIMIT 2').all(),row=rows[0];
  if(rows.length!==1||row.kind!==kind||row.schema_digest!==digest(db)
    ||typeof row.completed_at!=='number'||!Number.isSafeInteger(row.completed_at)||row.completed_at<=0)throw Error('NEWS_UNSUPPORTED_VERSION');
  if(kind==='metadata'&&row.version===1&&row.script_digest===metadataV1ScriptDigest){
    if(!initialize)throw Error('NEWS_MIGRATION_REQUIRED');
    return 'snapshots';
  }
  if(row.version!==(kind==='metadata'?2:1)||row.script_digest!==script(kind))throw Error('NEWS_UNSUPPORTED_VERSION');
  return null;
}
export function applyNewsMigration(db:DatabaseSync,bridge:NewsDatabase,kind:Kind,migration:Exclude<NewsMigration,null>){
  if(migration==='snapshots'){
    if(kind!=='metadata')throw Error('NEWS_UNSUPPORTED_VERSION');
    bridge.exec('CREATE TABLE news_snapshots (item_id TEXT PRIMARY KEY, payload TEXT NOT NULL)');
    bridge.run('UPDATE _relay_news_migrations SET version=2,script_digest=?,schema_digest=?,completed_at=? WHERE version=1',
      [script(kind),digest(db),Date.now()]);
    return;
  }
  (kind==='metadata'?initializeNewsMetadataSchema:initializeNewsShardSchema)(bridge);
  bridge.exec(journal);bridge.run('INSERT INTO _relay_news_migrations VALUES(?,?,?,?,?)',
    [kind==='metadata'?2:1,kind,script(kind),digest(db),Date.now()]);
}
