// ADMIN_SECRET manual-pay queue + manual-paid marking, one Vercel function
// (Hobby 12-function cap). Public URLs preserved via vercel.json rewrites:
// GET /api/admin/manual-queue, POST /api/admin/manual-paid. See api/_manual.js.
const {makeManualQueueHandler,makeManualPaidHandler}=require('../_manual');
const queue=makeManualQueueHandler({app:'GlobalVoice'});
const paid=makeManualPaidHandler({app:'GlobalVoice'});
module.exports=async(req,res)=>{
  const url=String((req&&req.url)||'');
  if(url.includes('manual-paid')||url.includes('action=manual-paid')) return paid(req,res);
  return queue(req,res);
};
