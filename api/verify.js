const {pi,json}=require('./_pi');
const {createLimiter,guard,safeError}=require('./_guard');
const ipLimiter=createLimiter({limit:120,windowMs:60000});
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  if(!guard(req,res,json,{limiter:ipLimiter}))return;
  const token=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'').trim();
  if(!token||token.length>4096)return json(res,401,{error:'Missing Pi access token'});
  try{ const me=await pi('/me',{method:'GET',token}); return json(res,200,{uid:me.uid,username:me.username||null}); }
  catch(e){ const safe=safeError(e); return json(res,safe.status,{error:safe.error,code:safe.code}); }
};
