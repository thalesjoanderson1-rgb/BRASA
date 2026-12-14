import fs from 'node:fs';

/* capacitor config */
const cfg = JSON.parse(fs.readFileSync('capacitor.config.json', 'utf8'));
cfg.appName = 'BRASA';
fs.writeFileSync('capacitor.config.json', JSON.stringify(cfg, null, 2) + '\n');

/* manifest PWA */
const man = JSON.parse(fs.readFileSync('manifest.webmanifest', 'utf8'));
man.name = 'BRASA';
man.short_name = 'BRASA';
man.description = 'Catálogo de vídeos';
fs.writeFileSync('manifest.webmanifest', JSON.stringify(man, null, 2) + '\n');

/* index.html */
let html = fs.readFileSync('index.html', 'utf8');
html = html.replace(/<title>[^<]*<\/title>/, '<title>BRASA</title>');
html = html.replace('aria-label="NOVA">NOVA<i>.', 'aria-label="BRASA">BRASA<i>.');
fs.writeFileSync('index.html', html);

/* app.js — texto do "Sobre" */
let app = fs.readFileSync('js/app.js', 'utf8');
app = app.replace('NOVA 1.0 · catálogo local', 'BRASA 1.0 · catálogo local');
fs.writeFileSync('js/app.js', app);

console.log('titulo BRASA:', /<title>BRASA<\/title>/.test(html));
console.log('logo BRASA:', /BRASA<i>\./.test(html));
console.log('appName:', JSON.parse(fs.readFileSync('capacitor.config.json', 'utf8')).appName);
