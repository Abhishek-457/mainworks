import {isDeepStrictEqual} from 'node:util'

// The source server creates this private manifest from the entire checked backup.
// Compare the restored fields in the same transaction used to read tracked cases.
export async function checkedWork(db,repository,takenAt,source,receipt){
 if(!repository || receipt?.repository!==repository || receipt.digest!==source.digest ||
    receipt.takenAt!==takenAt || source.takenAt!==takenAt ||
    !/^sha256:[a-f0-9]{64}$/.test(source.digest) || !Array.isArray(source.work))
  throw Error('Source installation or backup date differs. No history exported.')
 const {rows}=await db.query(`
   select id, document->>'key' as key, document->>'title' as title,
          document->>'goal' as goal, document->>'stage' as stage
   from work_items order by id`)
 const expected=source.work.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)
 if(!isDeepStrictEqual(rows,expected))throw Error('Restored work differs from backup. No history exported.')
 return rows.map(({id,...item})=>item)
}

// Only the legacy release's own rename policy may select its shipped cases.
export function caseRepository(repository,work,release,includeSeeded){
 if(!includeSeeded)return repository
 if(!work || !release.isReleaseRepository?.(repository) || !release.mainworksRepository)
  throw Error('Seeded cases require a verified Mainworks source and its release mapping')
 return release.mainworksRepository
}
