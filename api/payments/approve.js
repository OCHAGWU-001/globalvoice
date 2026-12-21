const {pi,json}=require('../_pi');
const {createLimiter,guard,safeError}=require('../_guard');
const ipLimiter=createLimiter({limit:300,windowMs:60000}); // SDK retries ~every 10s; NAT-friendly
// Server-side approval (Phase I). Idempotent: the Pi SDK re-invokes the
// approval callback roughly every 10s on failure, so an already-approved
// payment returns ok instead of erroring and stalling the payment UI.
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  if(!guard(req,res,json,{limiter:ipLimiter}))return;
  const paymentId=String((req.body||{}).paymentId||'').trim();
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(paymentId))return json(res,400,{error:'valid paymentId required'});
  try{
    const token=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'').trim();
    // Payment lookup and identity check in parallel (one Pi round-trip
    // of latency instead of two sequential ones on the SDK retry path).
    const [payment,me]=await Promise.all([
      pi(`/payments/${encodeURIComponent(paymentId)}`,{method:'GET'}),
      token&&token.length<=4096?pi('/me',{method:'GET',token}):Promise.resolve(null),
    ]);
    if(payment.direction!=='user_to_app')return json(res,400,{error:'Not a user-to-app payment'});
    if(!payment.metadata||payment.metadata.kind!=='dataset_funding')return json(res,400,{error:'Payment is not a dataset_funding payment for this app'});
    if(me&&payment.user_uid!==me.uid)return json(res,403,{error:'Payment belongs to a different user'});
    if(payment.status&&(payment.status.cancelled||payment.status.user_cancelled))return json(res,409,{error:'Payment was cancelled'});
    if(payment.status&&payment.status.developer_approved)
      return json(res,200,{ok:true,alreadyApproved:true,paymentId,amount:Number(payment.amount)});
    const approved=await pi(`/payments/${encodeURIComponent(paymentId)}/approve`,{});
    return json(res,200,{ok:true,paymentId,amount:Number(approved.amount??payment.amount)});
  }catch(e){const safe=safeError(e);return json(res,safe.status,{error:safe.error,code:safe.code});}
};
