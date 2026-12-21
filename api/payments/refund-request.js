// Automatic refund-on-delete: verify + pay back immediately (see api/_refund.js).
const {makeRefundHandler}=require('../_refund');
module.exports=makeRefundHandler({fundingKind:'dataset_funding',metadataField:'requestId',itemField:'sampleId',payoutKind:'voice_clip_pay',memoLabel:'GlobalVoice refund'});
