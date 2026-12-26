function normalizeInteger(value, fallback) {
  const parsed = (typeof value === 'number') ? value : parseInt(value, 10);
  return Number.isInteger(parsed) ? parsed : fallback;
}

function isProtocolHidden(protocol, hideProtocols) {
  if (!Array.isArray(hideProtocols) || hideProtocols.length === 0)
    return false;

  const normalizedProtocol = normalizeInteger(protocol, -1);
  return hideProtocols.some((entry) => normalizeInteger(entry, null) === normalizedProtocol);
}

function processPeerObject(peerList, peer, networkPage) {
  const tableTypes = [
    {
      table_type: 'C',
      table: networkPage && networkPage.connections_table
    },
    {
      table_type: 'A',
      table: networkPage && networkPage.addnodes_table
    },
    {
      table_type: 'O',
      table: networkPage && networkPage.onetry_table
    }
  ];
  const newPeers = [];

  tableTypes.forEach(function(table_type) {
    const table = table_type.table;
    if (!table || !table.enabled)
      return;

    const normalized_port_filter = normalizeInteger(table.port_filter, -1);
    const peer_port = normalizeInteger(peer.port, -1);
    let add_peer = true;

    // filter out this peer in the following scenarios:
    // 1) if the peers port is not included in the port_filter setting
    // 2) if the port column/field should be hidden based on the port_filter
    //    setting and the peer has connected more than once on different ports
    // 3) if the peers protocol is included in the hide_protocols setting
    if (
      (
        normalized_port_filter > 0 &&
        normalized_port_filter != peer_port
      ) ||
      (
        normalized_port_filter == -1 &&
        peerList.some(item => item.address == peer.address && item.table_type == table_type.table_type)
      ) ||
      isProtocolHidden(peer.protocol, table.hide_protocols)
    )
      add_peer = false;

    if (add_peer) {
      newPeers.push(Object.assign({}, peer, { table_type: table_type.table_type }));
    }
  });

  return newPeers;
}

function filterPeerList(peers, tableSetting) {
  if (!Array.isArray(peers))
    return [];
  if (!tableSetting)
    return peers.slice();

  const normalized_port_filter = normalizeInteger(tableSetting.port_filter, -1);
  const filtered = peers.filter(function(peer) {
    if (!peer)
      return false;
    if (normalized_port_filter > 0 && normalizeInteger(peer.port, -1) !== normalized_port_filter)
      return false;
    if (isProtocolHidden(peer.protocol, tableSetting.hide_protocols))
      return false;
    return true;
  });

  if (normalized_port_filter !== -1)
    return filtered;

  // keep only the most recently seen record per address/protocol when the
  // port column is hidden so stale duplicate rows from different ports disappear
  const newestByKey = new Map();
  for (const peer of filtered) {
    const key = String(peer.address) + '\0' + normalizeInteger(peer.protocol, -1);
    const existing = newestByKey.get(key);
    const peerTime = peer.createdAt ? new Date(peer.createdAt).getTime() : 0;
    const existingTime = existing && existing.createdAt ? new Date(existing.createdAt).getTime() : 0;
    if (!existing || peerTime > existingTime)
      newestByKey.set(key, peer);
  }

  return filtered.filter((peer) => {
    const key = String(peer.address) + '\0' + normalizeInteger(peer.protocol, -1);
    return newestByKey.get(key) === peer;
  });
}

module.exports = {
  normalizeInteger,
  isProtocolHidden,
  processPeerObject,
  filterPeerList
};
