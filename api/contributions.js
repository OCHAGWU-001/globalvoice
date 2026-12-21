// Authenticated contribution records: contributor uid captured server-side
// from Pi /me, proof metadata only (no audio storage). See api/_records.js.
const {makeContributionsHandler}=require('./_records');
module.exports=makeContributionsHandler();
