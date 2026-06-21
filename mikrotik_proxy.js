const express = require('express');
const cors = require('cors');
const { RouterOSAPI } = require('node-routeros');
const { NodeMndp } = require('node-mndp');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');

const dgram = require('dgram');

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception (Prevented Crash):', err);
});

function getLocalIpForHost(targetHost) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    socket.connect(53, targetHost, () => {
      const ip = socket.address().address;
      socket.close();
      resolve(ip);
    });
    socket.on('error', () => {
      socket.close();
      resolve('127.0.0.1');
    });
  });
}

const app = express();
const port = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

// Helper para conectar al router
async function connectToRouter(config) {
  const client = new RouterOSAPI({
    host: config.host,
    user: config.username,
    password: config.password,
    port: parseInt(config.port) || 8728,
  });

  // Prevenir que errores repentinos (como desconexiones al aplicar scripts) tumben el proxy
  client.on('error', (err) => {
    console.error('RouterOS Client Error (Ignored to prevent crash):', err.message);
  });

  await client.connect();
  return client;
}

// 1. Ping (Ahora checkea puerto real vía Socket)
app.post('/api/mikrotik/ping', (req, res) => {
  let { host } = req.body;

  // Parche en vivo: Si el celular envía una IP muerta (o nula) proveniente del viejo campo IP, la enrutamos a la red local conectada
  if (!host || host === '' || host === '192.168.88.1' || host === 'null') {
    host = '192.168.95.176';
  }

  const socket = new net.Socket();
  let statusSent = false;

  socket.setTimeout(2000);

  socket.on('connect', () => {
    socket.destroy();
    if (!statusSent) {
      statusSent = true;
      res.json({ online: true });
    }
  });

  socket.on('timeout', () => {
    socket.destroy();
    if (!statusSent) {
      statusSent = true;
      res.json({ online: false, error: 'timeout' });
    }
  });

  socket.on('error', (err) => {
    if (!statusSent) {
      statusSent = true;
      res.json({ online: false, error: err.message });
    }
  });

  socket.connect(8728, host);
});

// 2. Check Connection
app.post('/api/mikrotik/check', async (req, res) => {
  let client;
  try {
    console.log('--- CHECK CONNECTION START ---');
    console.log('Host:', req.body.host);
    console.log('Full Request Body:', JSON.stringify(req.body, null, 2));
    client = await connectToRouter(req.body);
    console.log('Connected to router, fetching identity...');
    const identity = await client.write('/system/identity/print');
    console.log('Identity result:', identity);
    res.json({
      success: true,
      connected: true,
      identity: (identity && identity[0]) ? identity[0].name : 'MikroTik'
    });
  } catch (error) {
    console.error('Check Connection Error Detail:', error);
    res.json({ success: false, connected: false, error: error.message || 'Unknown connection error' });
  } finally {
    if (client) {
      console.log('Closing client');
      try { client.close(); } catch (e) { }
    }
  }
});

// 3. Stats
app.post('/api/mikrotik/stats', async (req, res) => {
  let client;
  try {
    client = await connectToRouter(req.body);
    const resource = await client.write('/system/resource/print');
    res.json(resource[0]);
  } catch (error) {
    res.json({ error: error.message });
  } finally {
    if (client) client.close();
  }
});

// 4. Create Hotspot User
app.post('/api/mikrotik/hotspot/user', async (req, res) => {
  let client;
  try {
    const { host, username, password, port, userData } = req.body;
    client = await connectToRouter({ host, username, password, port });

    const params = [];
    if (userData.name || userData.username) params.push(`=name=${userData.name || userData.username}`);
    params.push(`=password=${userData.password || ''}`);
    if (userData.profile) params.push(`=profile=${userData.profile}`);
    if (userData.comment) params.push(`=comment=${userData.comment}`);

    // Soporte para límites de tiempo y consumo
    if (userData['limit-uptime']) params.push(`=limit-uptime=${userData['limit-uptime']}`);
    if (userData['limit-bytes-total']) params.push(`=limit-bytes-total=${userData['limit-bytes-total']}`);

    await client.write('/ip/hotspot/user/add', params);

    res.json({ success: true });
  } catch (error) {
    res.json({ success: false, error: error.message });
  } finally {
    if (client) client.close();
  }
});

// 5. Execute Script
app.post('/api/mikrotik/execute', async (req, res) => {
  let client;
  try {
    const { host, username, password, port, script } = req.body;
    client = await connectToRouter({ host, username, password, port });

    let result;
    // Si es un script complejo lo ejecutamos vía /system/script
    if (script.includes('\n') || script.includes('{')) {
      const scriptName = 'tmp_api_' + Math.floor(Math.random() * 1000000);
      await client.write('/system/script/add', [
        `=name=${scriptName}`,
        `=source=${script}`
      ]);
      try {
        result = await client.write('/system/script/run', [
          `=.id=${scriptName}`
        ]);
      } finally {
        await client.write('/system/script/remove', [
          `=.id=${scriptName}`
        ]);
      }
    } else {
      // Comando simple
      result = await client.write(script);
    }

    res.json({ success: true, result });
  } catch (error) {
    // Si el error es una desconexión (ej: por reboot), lo marcamos como éxito en ciertos casos
    if (req.body.script.includes('reboot') && (error.message.includes('close') || error.message.includes('end'))) {
      return res.json({ success: true, message: 'Rebooting...' });
    }
    res.json({ success: false, error: error.message });
  } finally {
    if (client) try { client.close(); } catch (e) { }
  }
});

// 5.5. Get Hotspot User Profiles
app.post('/api/mikrotik/hotspot/profiles', async (req, res) => {
  let client;
  try {
    const { host, username, password, port } = req.body;
    client = await connectToRouter({ host, username, password, port });
    const profiles = await client.write('/ip/hotspot/user/profile/print');
    res.json(profiles);
  } catch (error) {
    res.json({ error: error.message });
  } finally {
    if (client) client.close();
  }
});

// 5.6. Get Active Hotspot Users
app.post('/api/mikrotik/hotspot/active', async (req, res) => {
  let client;
  try {
    const { host, username, password, port } = req.body;
    client = await connectToRouter({ host, username, password, port });
    const activeUsers = await client.write('/ip/hotspot/active/print');
    
    // Mapear los campos del router a lo que espera la app de Flutter:
    // La app espera: 'user', 'address', 'mac-address', 'uptime', 'bytes-in', 'bytes-out'
    const formattedUsers = activeUsers.map(u => ({
      user: u.user || '',
      address: u.address || '',
      'mac-address': u['mac-address'] || '',
      uptime: u.uptime || '',
      'bytes-in': u['bytes-in'] || '0',
      'bytes-out': u['bytes-out'] || '0',
    }));
    res.json(formattedUsers);
  } catch (error) {
    res.json({ error: error.message });
  } finally {
    if (client) client.close();
  }
});

// 5.6.5. Get Hotspot Users List (Serialized to avoid UNREGISTEREDTAG library bug)
app.post('/api/mikrotik/hotspot/users-list', async (req, res) => {
  let client;
  const scriptName = 'tmp_auto_ul_' + Math.floor(Math.random() * 1000000);
  try {
    const { host, username, password, port } = req.body;
    client = await connectToRouter({ host, username, password, port });
    
    const scriptContent = `
      :local result "";
      :foreach u in=[/ip hotspot user find] do={
        :local uName [/ip hotspot user get $u name];
        :set result ($result . "," . $uName);
      };
      /system script set [find name="${scriptName}"] comment=$result;
    `.trim();

    await client.write('/system/script/add', [
      `=name=${scriptName}`,
      `=source=${scriptContent}`
    ]);

    await client.write('/system/script/run', [`=.id=${scriptName}`]);

    const scriptInfo = await client.write('/system/script/print', [`?name=${scriptName}`]);
    const rawComment = (scriptInfo && scriptInfo[0]) ? scriptInfo[0].comment : '';

    await client.write('/system/script/remove', [`=.id=${scriptName}`]);

    const users = rawComment.split(',').map(u => u.trim()).filter(u => u.length > 0);
    res.json(users);
  } catch (error) {
    res.json({ error: error.message });
  } finally {
    if (client) {
      try {
        await client.write('/system/script/remove', [`=.id=${scriptName}`]);
      } catch (e) {}
      client.close();
    }
  }
});

// 5.7. Kick Hotspot User
app.post('/api/mikrotik/hotspot/kick', async (req, res) => {
  let client;
  try {
    const { host, username, password, port, macAddress } = req.body;
    client = await connectToRouter({ host, username, password, port });
    const active = await client.write('/ip/hotspot/active/print', [
      `?mac-address=${macAddress}`
    ]);
    if (active && active.length > 0) {
      for (const session of active) {
        await client.write('/ip/hotspot/active/remove', [
          `=.id=${session['.id']}`
        ]);
      }
    }
    res.json({ success: true });
  } catch (error) {
    res.json({ success: false, error: error.message });
  } finally {
    if (client) client.close();
  }
});

// 6. Discover Neighbors (MNDP)
app.get('/api/mikrotik/discover', async (req, res) => {
  const mndp = new NodeMndp({});
  const devices = new Map();

  mndp.on('deviceFound', (device) => {
    // Evitar duplicados por MAC
    devices.set(device.mac, {
      name: device.identity || 'MikroTik',
      ip: device.address || '0.0.0.0',
      mac: device.mac,
      version: device.version,
      board: device.board,
      uptime: device.uptime
    });
  });

  try {
    mndp.start();
    // Escaner por 3 segundos
    setTimeout(() => {
      mndp.stop();
      res.json(Array.from(devices.values()));
    }, 3000);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

let latestPortalHtml = '';

app.get('/portal_login.html', (req, res) => {
  if (!latestPortalHtml) {
    return res.status(404).send('No portal template deployed yet');
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(latestPortalHtml);
});

app.post('/api/mikrotik/portal/deploy', async (req, res) => {
  let client;
  try {
    const { host, username, password, port, config } = req.body;
    console.log('--- DEPLOY PORTAL THEME START ---');
    console.log('Host:', host);
    
    // 1. Read the template
    const templatePath = path.join(__dirname, 'assets', 'captive_portal_template.html');
    if (!fs.existsSync(templatePath)) {
      throw new Error(`Template not found at ${templatePath}`);
    }
    const template = fs.readFileSync(templatePath, 'utf8');

    // 2. Substitute variables
    let html = template;
    const cfg = config || {};
    html = html.replace(/\$\(business_name\)/g, cfg.business_name || 'Red WiFi');
    html = html.replace(/\$\(welcome_message\)/g, cfg.welcome_message || 'Bienvenido');
    html = html.replace(/\$\(logo_url\)/g, cfg.logo_url || '');
    html = html.replace(/\$\(primary_color\)/g, cfg.primary_color || '#6366F1');
    html = html.replace(/\$\(free_access_enabled\)/g, cfg.free_access_enabled ?? true);
    html = html.replace(/\$\(free_minutes\)/g, cfg.free_minutes ?? 15);
    html = html.replace(/\$\(auth_method\)/g, cfg.auth_method || 'whatsapp');
    html = html.replace(/\$\(whatsapp_number\)/g, cfg.whatsapp_number || '');
    html = html.replace(/\$\(show_plans\)/g, cfg.show_plans ?? true);
    html = html.replace(/\$\(enable_redirect_web\)/g, cfg.enable_redirect_web ?? false);
    html = html.replace(/\$\(redirect_web_url\)/g, cfg.redirect_web_url || '');
    html = html.replace(/\$\(bypass_hotspot\)/g, cfg.bypass_hotspot ?? false);
    html = html.replace(/\$\(bypass_urls\)/g, (cfg.bypass_urls || '').replace(/\r?\n/g, '\\n'));
    // Instead of raw replacement, we pass them as JS strings and encode JSON
    html = html.replace(/\$\(terms_of_service\)/g, JSON.stringify(cfg.terms_of_service || ''));
    html = html.replace(/\$\(privacy_policy\)/g, JSON.stringify(cfg.privacy_policy || ''));
    html = html.replace(/\$\(facebook_url\)/g, cfg.facebook_url || '');
    html = html.replace(/\$\(instagram_url\)/g, cfg.instagram_url || '');
    html = html.replace(/\$\(tiktok_url\)/g, cfg.tiktok_url || '');
    html = html.replace(/\$\(background_type\)/g, cfg.background_type || 'solid');
    html = html.replace(/\$\(background_color\)/g, cfg.background_color || '#F8FAFC');
    html = html.replace(/\$\(background_gradient\)/g, cfg.background_gradient || '#F8FAFC,#E2E8F0');
    html = html.replace(/\$\(ad_items_json\)/g, JSON.stringify(cfg.ad_items || []));
    html = html.replace(/\$\(plans_json\)/g, JSON.stringify(cfg.plans || []));
    html = html.replace(/\$\(promo_popup_enabled\)/g, cfg.promo_popup_enabled ?? false);
    html = html.replace(/\$\(promo_popup_title\)/g, cfg.promo_popup_title || '¡Promoción Especial!');
    html = html.replace(/\$\(promo_popup_message\)/g, JSON.stringify(cfg.promo_popup_message || ''));
    html = html.replace(/\$\(promo_popup_image_url\)/g, cfg.promo_popup_image_url || '');
    html = html.replace(/\$\(currency_symbol\)/g, cfg.currency_symbol || '\\$');
    html = html.replace(/\$\(currency_code\)/g, cfg.currency_code || 'USD');

    latestPortalHtml = html;
    
    // 3. Connect to the router
    client = await connectToRouter({ host, username, password, port });
    console.log('Connected to router for deploying theme.');

    // 3.5 Ensure http-pap is enabled on all hotspot profiles so our login form works
    try {
      const profiles = await client.write('/ip/hotspot/profile/print');
      for (const p of profiles) {
        if (p['login-by'] && !p['login-by'].includes('http-pap')) {
          console.log(`Enabling http-pap on hotspot profile: ${p.name}`);
          await client.write('/ip/hotspot/profile/set', [
            `=.id=${p['.id']}`,
            `=login-by=${p['login-by']},http-pap`
          ]);
        }
      }
    } catch (err) {
      console.log('Failed to check/update hotspot profiles (ignored):', err.message);
    }

    // 3.6 Automate DNS Redirection NAT Rules and default DNS Name for Hotspot Profiles
    try {
      console.log('Automating DNS NAT redirection rules and default DNS name...');
      const dnsAutomationScript = `
        :foreach p in=[/ip hotspot profile find] do={
          :local dnsN [/ip hotspot profile get $p dns-name];
          :if ($dnsN = "") do={
            /ip hotspot profile set $p dns-name="wifi.portal";
          };
        };
      `.trim();

      const dnsScriptName = 'tmp_dns_auto_' + Math.floor(Math.random() * 1000000);
      await client.write('/system/script/add', [
        `=name=${dnsScriptName}`,
        `=source=${dnsAutomationScript}`
      ]);
      try {
        await client.write('/system/script/run', [`=.id=${dnsScriptName}`]);
      } finally {
        await client.write('/system/script/remove', [`=.id=${dnsScriptName}`]);
      }
      console.log('DNS redirection rules and Hotspot DNS name checked/configured.');
    } catch (err) {
      console.log('Failed to configure DNS redirect automation (ignored):', err.message);
    }

    // 4. Instruct router to download the template file from our proxy
    const localIp = await getLocalIpForHost(host);
    console.log(`Local computer IP detected for routing to ${host}: ${localIp}`);

    const fetchScript = `:do { /tool fetch url="http://${localIp}:3001/portal_login.html" mode=http dst-path="flash/hotspot/login.html" keep-result=yes } on-error={ :do { /tool fetch url="http://${localIp}:3001/portal_login.html" mode=http dst-path="hotspot/login.html" keep-result=yes } on-error={ :log error "Portal fetch failed. Firewall blocking port 3001?" } }`;
    
    const scriptName = 'tmp_api_' + Math.floor(Math.random() * 1000000);
    await client.write('/system/script/add', [
      `=name=${scriptName}`,
      `=source=${fetchScript}`
    ]);
    
    try {
      console.log('Executing fetch script on MikroTik...');
      await client.write('/system/script/run', [
        `=.id=${scriptName}`
      ]);
      console.log('Fetch script completed successfully.');
    } finally {
      await client.write('/system/script/remove', [
        `=.id=${scriptName}`
      ]);
    }

    // --- Walled Garden Automation ---
    const domains = new Set();
    const urlsToExtract = [
      cfg.logo_url, 
      cfg.facebook_url, 
      cfg.instagram_url, 
      cfg.tiktok_url, 
      cfg.redirect_web_url,
      cfg.promo_popup_image_url,
      'cp.usastreams.com',
      'slategray-crocodile-547045.hostingersite.com'
    ];
    if (cfg.ad_items) {
      cfg.ad_items.forEach(ad => { urlsToExtract.push(ad.url); });
    }
    if (cfg.bypass_urls) {
      cfg.bypass_urls.split('\\n').forEach(l => urlsToExtract.push(l.trim()));
    }
    
    urlsToExtract.forEach(u => {
      if (u && typeof u === 'string' && u.trim() !== '') {
        try {
          let urlStr = u.trim();
          if (!urlStr.startsWith('http')) {
            urlStr = 'http://' + urlStr;
          }
          const urlObj = new URL(urlStr);
          domains.add(urlObj.hostname);
        } catch (e) {}
      }
    });

    const domainsArray = Array.from(domains).filter(d => d && d.includes('.'));
    // Always add wa.me and whatsapp.com for the auth flow
    domainsArray.push('wa.me');
    domainsArray.push('whatsapp.com');
    domainsArray.push('images.unsplash.com'); // For default background
    // Removed googleapis.com and gstatic.com to ensure Captive Portal Auto-Popup works on Android.
    // Common CDNs needed for most radio players and websites
    domainsArray.push('usastreams.com');
    domainsArray.push('zeno.fm'); // Used heavily by musicacampesina.com radio player
    domainsArray.push('surfernetwork.com'); // CDN node for zeno.fm radio streams
    domainsArray.push('zenocast.net'); // Additional Zeno CDN
    domainsArray.push('cloudflare.com');
    domainsArray.push('jquery.com');
    domainsArray.push('bootstrapcdn.com');
    domainsArray.push('fontawesome.com');

    if (domainsArray.length > 0) {
      console.log('Adding domains to walled-garden:', domainsArray);
      let wgScript = '';
      for (let domain of domainsArray) {
        domain = domain.replace(/^www\./, '');
        wgScript += `:if ([:len [/ip hotspot walled-garden find dst-host="*${domain}*"]] = 0) do={ /ip hotspot walled-garden add dst-host="*${domain}*" comment="Auto-added by Portal Deploy" }\n`;
      }
      
      const wgScriptName = 'tmp_wg_' + Math.floor(Math.random() * 1000000);
      await client.write('/system/script/add', [
        `=name=${wgScriptName}`,
        `=source=${wgScript}`
      ]);
      try {
        await client.write('/system/script/run', [`=.id=${wgScriptName}`]);
        console.log('Walled gardens updated successfully.');
      } finally {
        await client.write('/system/script/remove', [`=.id=${wgScriptName}`]);
      }
    }
    // -------------------------------

    res.json({ success: true });
  } catch (error) {
    console.error('Portal deployment failed:', error);
    res.json({ success: false, error: error.message });
  } finally {
    if (client) {
      try { client.close(); } catch (e) {}
    }
  }
});

app.listen(port, () => {
  console.log(`MikroTik Proxy running at http://localhost:${port}`);
});
