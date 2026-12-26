// Both the release signer and Electron consume exactly the same bytes.
exports.notesPayload = function notesPayload(manifestPayload, notes) {
  if (typeof notes !== 'string' || !notes.trim() || notes.length > 1800) {
    throw new Error('Invalid release notes');
  }
  return JSON.stringify(['vigil-release-notes-v1', manifestPayload, notes]);
};
