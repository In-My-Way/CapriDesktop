import { app } from 'electron'
import fs from 'fs'
import path from 'path'
import { commentMinutes } from '../../shared/mac-feature-policy'
import { voiceDataDir, speechModelsDir } from './app-paths'
// The plain-file download (capri-files) is complete once its manifest exists and every file it lists is on disk at the recorded size
function plainFolderComplete(folder:string):boolean {
  try {
    const unfinished=path.join(folder,'.cache','huggingface','download')
    if(fs.existsSync(unfinished) && fs.readdirSync(unfinished).some(n=>n.endsWith('.incomplete'))) return false
    const files=JSON.parse(fs.readFileSync(path.join(folder,'.capri-complete.json'),'utf8')).files as Record<string,number>|undefined
    if(!files || typeof files!=='object' || !files['model.bin']) return false
    return Object.entries(files).every(([rel,size])=>{
      const full=path.join(folder,...rel.split('/'))
      return fs.statSync(full).isFile() && fs.statSync(full).size===size
    })
  } catch { return false }
}
export function featureSettings() {
  let screenCommentMinutes=0
  let gameCommentMinutes=0
  let gamingMode=false
  let speechModel:'base'|'small'='base'
  try { screenCommentMinutes=commentMinutes(JSON.parse(fs.readFileSync(path.join(app.getPath('userData'),'mac-features.json'),'utf8')).screenCommentMinutes) } catch {}
  try { gameCommentMinutes=commentMinutes(JSON.parse(fs.readFileSync(path.join(app.getPath('userData'),'mac-features.json'),'utf8')).gameCommentMinutes ?? 0) } catch {}
  try { gamingMode=JSON.parse(fs.readFileSync(path.join(app.getPath('userData'),'mac-features.json'),'utf8')).gamingMode===true } catch {}
  try { if(JSON.parse(fs.readFileSync(path.join(voiceDataDir(),'speech-recognition.json'),'utf8')).model==='small') speechModel='small' } catch {}
  const repoDir=path.join(speechModelsDir(),`models--Systran--faster-whisper-${speechModel}`)
  const root=path.join(repoDir,'snapshots')
  let speechReady=false
  try { speechReady=fs.readdirSync(root).some(dir=>fs.existsSync(path.join(root,dir,'model.bin'))) } catch {}
  if(!speechReady) speechReady=plainFolderComplete(path.join(repoDir,'capri-files'))
  return {screenCommentMinutes,gameCommentMinutes,gamingMode,speechModel,speechReady}
}
export function saveFeatures(update: {screenCommentMinutes?:number;gameCommentMinutes?:number;gamingMode?:boolean;speechModel?:'base'|'small'}) {
  const previous=featureSettings()
  if(update.gamingMode!==undefined && typeof update.gamingMode!=='boolean') throw new Error('Invalid game mode')
  if(update.screenCommentMinutes!==undefined || update.gameCommentMinutes!==undefined || update.gamingMode!==undefined) {
    const screenCommentMinutes=update.screenCommentMinutes===undefined ? previous.screenCommentMinutes : commentMinutes(update.screenCommentMinutes)
    const gameCommentMinutes=update.gameCommentMinutes===undefined ? previous.gameCommentMinutes : commentMinutes(update.gameCommentMinutes)
    fs.writeFileSync(path.join(app.getPath('userData'),'mac-features.json'),JSON.stringify({screenCommentMinutes,gameCommentMinutes,gamingMode:update.gamingMode ?? previous.gamingMode}))
  }
  if(update.speechModel!==undefined) {
    if(!['base','small'].includes(update.speechModel)) throw new Error('Invalid speech model')
    fs.writeFileSync(path.join(voiceDataDir(),'speech-recognition.json'),JSON.stringify({model:update.speechModel}))
  }
  return {...previous,...featureSettings()}
}
