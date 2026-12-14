// Regenerate the fixed paper and binding once, outside the browser's loading path.
import { chromium } from 'playwright';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage();
  await page.addScriptTag({ path: fileURLToPath(new URL('../docs/book.js', import.meta.url)) });
  const data = await page.evaluate(() => {
    const layer = document.createElement('canvas');
    const width = layer.width = 1480;
    layer.height = Math.round(width * .84);
    const still = layer.getContext('2d');
    const { colors, random, drawSheet, sheet } = bookRenderer(layer);
    still.fillStyle = '#ffffff';
    still.fillRect(0, 0, width, layer.height);
    for (let i=0;i<10;i++) {
      for (const side of [-1,1]) {
        const spread = .005*i;
        drawSheet(still,sheet(side, -.055+spread, .27+spread,i*.006),1250,.3+i*.062,false);
      }
    }
    for (const side of [-1,1]) {
      drawSheet(still,sheet(side,-.018,.64,.063),78000,.98,true);
      drawSheet(still,sheet(side,.021,.97,.066,.017*side),104000,1.14,true);
      drawSheet(still,sheet(side,side===1?.121:.117,1.07,.074,.053*side),118000,1.24,true);
    }
    drawSheet(still,sheet(-1,.24,1.04,.078,-.066),122000,1.2,true);
    drawSheet(still,sheet(1,.35,.96,.077,.085),125000,1.2,true);
    drawSheet(still,sheet(1,.595,.9,.078,.119),120000,1.2,true);
    const spread=sheet(1,.595,.9,.078,.119);
    for(let i=0;i<12600;i++) {
      const [x,y]=random()<.52?spread(random(),1):spread(1,random());
      const size=random()**2 * width/860;
      const dist=random()**2;
      still.globalAlpha=(1-dist)*random()*.89;
      still.fillStyle=colors[i%6];still.fillRect((x+dist*(random()-.12)*.49)*width,(y-dist*random()*.29)*layer.height,size,size);
    }
    still.globalAlpha=1;
    return layer.toDataURL('image/webp', .87).split(',')[1];
  });
  await writeFile(new URL('../docs/media/book.webp', import.meta.url), Buffer.from(data, 'base64'));
} finally {
  await browser.close();
}
