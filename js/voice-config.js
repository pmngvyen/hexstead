// Voice chat config.
//
// Voice chat connects players' browsers directly to each other. The servers below help two
// browsers find a path between them. These free public STUN servers are enough for most
// home Wi-Fi and phone connections.
//
// If two people are both in voice chat but can't hear each other (the voice list shows
// "Couldn't connect"), a network between them blocks direct connections. A TURN relay fixes
// that: sign up for a free TURN plan (see the README) and add its details to the list, e.g.
//
//   { urls: 'turn:YOUR-TURN-SERVER:443?transport=tcp', username: 'YOUR-USERNAME', credential: 'YOUR-PASSWORD' },

export const iceServers = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];
