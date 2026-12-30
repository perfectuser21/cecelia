import {rateLimit} from 'express-rate-limit';
import {TASK_MUTATION_RATE_LIMIT_OPTIONS} from './task-mutation-rate-limit.js';
import {requireInternalService} from '../middleware/internal-auth.js';
import {historicalDelivery,historicalRequest} from '../lib/historical-delivery.js';

export function registerHistoricalDelivery(router,pool,options) {
 const limiter=rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS);
 for(const phase of ['prepare','complete']) {
  router.post('/historical-delivery/'+phase,limiter,requireInternalService,async(req,res)=>{
   res.set('Cache-Control','no-store');
   const parsed=historicalRequest[phase].safeParse(req.body);
   if(!parsed.success)return res.status(400).json({code:'HISTORICAL_DELIVERY_INVALID'});
   try {return res.json(await historicalDelivery(pool,phase,parsed.data,options));}
   catch {return res.status(409).json({code:'HISTORICAL_DELIVERY_UNCONFIRMED'});}
  });
 }
}
