const peerUtils = require('../lib/peers');
const db = require('../lib/database');
const Peers = require('../models/peers');
const settings = require('../lib/settings');

describe('peer table filtering', function() {
  function makeNetworkPage(overrides) {
    const table = {
      enabled: true,
      port_filter: 0,
      hide_protocols: []
    };
    const net = {
      connections_table: Object.assign({}, table, overrides && overrides.connections_table),
      addnodes_table: Object.assign({}, table, overrides && overrides.addnodes_table),
      onetry_table: Object.assign({}, table, overrides && overrides.onetry_table)
    };
    return net;
  }

  it('hides protocol 0 and string "0" when hide_protocols contains 0', function() {
    const networkPage = makeNetworkPage({
      connections_table: { hide_protocols: [0] },
      addnodes_table: { hide_protocols: [0] },
      onetry_table: { hide_protocols: [0] }
    });

    expect(peerUtils.processPeerObject([], { address: '192.0.2.1', port: '25715', protocol: 0 }, networkPage)).toEqual([]);
    expect(peerUtils.processPeerObject([], { address: '192.0.2.1', port: '25715', protocol: '0' }, networkPage)).toEqual([]);
  });

  it('keeps protocol 0 when hide_protocols is empty or contains other protocols', function() {
    const networkPage = makeNetworkPage();

    expect(peerUtils.processPeerObject([], { address: '192.0.2.1', port: '25715', protocol: 0 }, networkPage).length).toEqual(3);

    const hidden = makeNetworkPage({
      connections_table: { hide_protocols: [70927] },
      addnodes_table: { hide_protocols: [70927] },
      onetry_table: { hide_protocols: [70927] }
    });
    expect(peerUtils.processPeerObject([], { address: '192.0.2.1', port: '25715', protocol: 0 }, hidden).length).toEqual(3);
  });

  it('treats port_filter 0 as show all ports and port_filter -1 as hide port/deduplicate', function() {
    const showAll = makeNetworkPage();
    const first = peerUtils.processPeerObject([], { address: '192.0.2.1', port: '25715', protocol: 70927 }, showAll);
    expect(first.length).toEqual(3);

    const duplicateSecondPort = peerUtils.processPeerObject(first, { address: '192.0.2.1', port: '25716', protocol: 70927 }, showAll);
    expect(duplicateSecondPort.length).toEqual(3);

    const hidePort = makeNetworkPage({
      connections_table: { port_filter: -1 },
      addnodes_table: { port_filter: -1 },
      onetry_table: { port_filter: -1 }
    });
    const firstHiddenPort = peerUtils.processPeerObject([], { address: '192.0.2.1', port: '25715', protocol: 70927 }, hidePort);
    expect(firstHiddenPort.length).toEqual(3);
    const duplicateHiddenPort = peerUtils.processPeerObject(firstHiddenPort, { address: '192.0.2.1', port: '25716', protocol: 70927 }, hidePort);
    expect(duplicateHiddenPort).toEqual([]);
  });

  it('filters port_filter at read time and deduplicates when port_filter is -1', function() {
    const peers = [
      { address: '192.0.2.1', port: '25714', protocol: '70927', createdAt: '2026-01-01T00:00:00Z' },
      { address: '192.0.2.2', port: '39066', protocol: '70927', createdAt: '2026-01-01T00:00:00Z' },
      { address: '192.0.2.1', port: '25714', protocol: '70927', createdAt: '2026-01-02T00:00:00Z' },
      { address: '192.0.2.1', port: '25714', protocol: '0', createdAt: '2026-01-03T00:00:00Z' }
    ];

    const only25714 = peerUtils.filterPeerList(peers, { port_filter: 25714, hide_protocols: [0] });
    expect(only25714.map(p => `${p.address}:${p.port}:${p.protocol}`)).toEqual([
      '192.0.2.1:25714:70927',
      '192.0.2.1:25714:70927'
    ]);

    const hiddenPorts = peerUtils.filterPeerList(peers, { port_filter: -1, hide_protocols: [0] });
    expect(hiddenPorts.map(p => `${p.address}:${p.port}`)).toEqual([
      '192.0.2.2:39066',
      '192.0.2.1:25714'
    ]);

    const showAll = peerUtils.filterPeerList(peers, { port_filter: 0, hide_protocols: [0] });
    expect(showAll.length).toEqual(3);
  });

  it('filters stale rows by port and protocol when reading peers from the database', function(done) {
    const origFind = Peers.find;
    const origNet = {
      connections_table: settings.network_page.connections_table,
      addnodes_table: settings.network_page.addnodes_table,
      onetry_table: settings.network_page.onetry_table
    };
    const table = { enabled: true, port_filter: 25714, hide_protocols: [0] };
    settings.network_page.connections_table = Object.assign({}, table);
    settings.network_page.addnodes_table = Object.assign({}, table);
    settings.network_page.onetry_table = Object.assign({}, table);

    const docsByType = {
      C: [
        { address: '192.0.2.1', port: '25714', protocol: '0', table_type: 'C' },
        { address: '192.0.2.2', port: '25714', protocol: '70927', table_type: 'C' },
        { address: '192.0.2.3', port: '39066', protocol: '70927', table_type: 'C' }
      ],
      A: [{ address: '192.0.2.4', port: '39066', protocol: '0', table_type: 'A' }],
      O: [{ address: '192.0.2.5', port: '39066', protocol: '70927', table_type: 'O' }]
    };

    Peers.find = function(query) {
      const result = docsByType[query.table_type] || [];
      const chain = {
        select() { return chain; },
        sort() { return chain; },
        lean() { return chain; },
        exec() { return Promise.resolve(result); }
      };
      return chain;
    };

    db.get_peers(false, function(connectionPeers, addnodePeers, onetryPeers) {
      Peers.find = origFind;
      settings.network_page.connections_table = origNet.connections_table;
      settings.network_page.addnodes_table = origNet.addnodes_table;
      settings.network_page.onetry_table = origNet.onetry_table;
      try {
        expect(connectionPeers.map(p => p.address)).toEqual(['192.0.2.2']);
        expect(addnodePeers).toEqual([]);
        expect(onetryPeers).toEqual([]);
        done();
      } catch (err) {
        done.fail(err);
      }
    });
  });
});
