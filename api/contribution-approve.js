// Requester approve: verified dataset owner triggers the idempotent clip
// payout to the captured contributor uid. See api/_records.js.
const {makeContributionApproveHandler}=require('./_records');
module.exports=makeContributionApproveHandler({app:'GlobalVoice',itemField:'sampleId',memoLabel:'GlobalVoice clip pay'});
