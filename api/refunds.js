// Own refund queue records (authenticated) for client merge. See api/_records.js.
// Also serves POST /api/payout-address via vercel.json rewrite
// (?action=payout-address): Vercel Hobby 12-function cap, URL unchanged.
const {makeOwnRefundsHandler,makePayoutAddressHandler}=require('./_records');
const refunds=makeOwnRefundsHandler();
const payoutAddress=makePayoutAddressHandler();
module.exports=async(req,res)=>{
  const url=String((req&&req.url)||'');
  if(url.includes('action=payout-address')||url.includes('/payout-address')) return payoutAddress(req,res);
  return refunds(req,res);
};
