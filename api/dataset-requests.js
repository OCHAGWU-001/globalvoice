// Cross-device dataset requests (GET board/mine, POST authenticated).
// Funded records verify the original Pi payment. See api/_records.js.
const {makeDatasetRequestsHandler}=require('./_records');
module.exports=makeDatasetRequestsHandler();
