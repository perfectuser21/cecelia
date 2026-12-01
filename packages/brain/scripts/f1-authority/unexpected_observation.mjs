import {pathToFileURL} from 'node:url';
if(process.env.POTETO_F1_RUNTIME!=='/tmp/f1-protected/runtime.mjs')throw Error('F1_PROTECTED_RUNTIME_REQUIRED');
const {runProtectedF1Driver}=await import(pathToFileURL(process.env.POTETO_F1_RUNTIME));
await runProtectedF1Driver('unexpected_observation');
