'use strict';

const $ = selector => document.querySelector(selector);
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const motion = $('#motion');
const animate = () => motion.getAttribute('aria-pressed') !== 'true' && !reduced.matches;

const excerpt = $('#excerpt');
const chunks = siteEnglish ? [
  [...excerpt.children].map(p => p.textContent),
  ['“The sky cleared ages ago. Listen. It’s the camphor tree that’s still raining.”', 'I stepped back into the road and looked up. Half the branches shaded the tiled roof. The rest reached out over the valley.'],
  ['A breeze rose from the valley, catching the sunlit leaves first.', 'Rain pattered overhead again. The woman wiped her fingers on a cloth and poured me a bowl of tea.']
] : [
  [...excerpt.children].map(p => p.textContent),
  ['“天早就晴了。你听，是那棵樟树还在下雨。”','我退到路心，仰起头。好大一棵树，半边枝叶铺在青瓦上，另半边伸到溪谷里去了。'],
  ['风从谷底上来，先把向阳的那几片叶子吹得一亮。','接着，头顶上便响起一阵密密的雨声。阿婆拿抹布搭了搭手指，给我倒了一碗茶。']
];
const names = ['第一段','第二段','第三段'];
let position = 0;
function display(index, restored) {
  position = index;
  const paragraphs = chunks[index].map(line => {
    const paragraph = document.createElement('p');
    paragraph.textContent = line;
    return paragraph;
  });
  excerpt.replaceChildren(...paragraphs);
  excerpt.classList.toggle('returned', restored);
  if (siteEnglish) {
    const titles = ['From the beginning', 'Where is the rain coming from?', 'End of sample'];
    $('#read-state').textContent = restored ? `Resumed at part ${index + 1}` : `Part ${index + 1} · ${titles[index]}`;
    $('#next').firstChild.textContent = index === chunks.length - 1 ? 'Start over ' : 'Read on ';
  } else {
    $('#read-state').textContent = restored ? `上次读到${names[index]}，从这里继续` : `${names[index]} · ${index === 0 ? '从头开始' : index === 1 ? '雨声从哪儿来？' : '试读到这里结束'}`;
    $('#next').firstChild.textContent = index === chunks.length - 1 ? '回到开头 ' : '读下一段 ';
  }
  if (animate()) paragraphs.forEach((item, i) => item.animate([
    {opacity:.4, transform:`translateY(${restored ? 0 : 12}px)`},
    {opacity:1, transform:'translateY(0)'}
  ], {duration:330, delay:i*75, fill:'backwards', easing:'ease-out'}));
}
$('#next').addEventListener('click', () => display((position + 1) % chunks.length, false));
$('#restore').addEventListener('click', () => {
  const saved = position;
  excerpt.replaceChildren();
  if (animate()) $('.reader').animate([{transform:'scale(.97)',opacity:.68},{transform:'scale(1)',opacity:1}], {duration:400});
  display(saved, true);
});

const tabs = [...document.querySelectorAll('[role=tab]')];
const screenImage = $('#screen');
const previews = siteEnglish ? [
  ['write', screenImage.alt, $('#caption').textContent],
  ['source', 'Markdown source with a chapter outline', 'Switch between source and formatted text without changing your theme.'],
  ['read', 'Mermaid code alongside a route diagram', 'Edit Mermaid code on the left and see the diagram update on the right, even offline.'],
  ['reader', 'Dark TXT reader with a chapter list', 'Pick a chapter from the outline. Use the left and right arrow keys to turn pages.']
] : [
  ['write', screenImage.alt, $('#caption').textContent],
  ['source','浅色主题下《雨停在檐上》的 Markdown 源码和章节大纲。','同一篇文稿，随时在排版和源码之间切换。两种视图都跟随当前主题。'],
  ['read','左侧是 Mermaid 源码，右侧显示青岚山行路图的路线分支。','在左边编辑 Mermaid 源码，右边同步预览流程图。断网也能画。'],
  ['reader','深色 TXT 阅读器与七个章节的目录。','点目录跳到想看的章节。在阅读模式下，用左右方向键翻页。']
];
function showPreview(index) {
  const [name,alt,caption] = previews[index];
  tabs.forEach((tab, i) => {
    tab.setAttribute('aria-selected', String(i === index));
    tab.tabIndex = i === index ? 0 : -1;
  });
  $('#preview').setAttribute('aria-labelledby', tabs[index].id);
  $('#caption').textContent = caption;
  $('#full').href = screenImage.src = `media/${name}.webp`;
  screenImage.alt = alt;
  if (animate()) screenImage.animate([{opacity:.48},{opacity:1}], {duration:340, easing:'ease-out'});
}
tabs.forEach((tab,i) => {
  tab.addEventListener('click', () => showPreview(i));
  tab.addEventListener('keydown', e => {
    const count = tabs.length;
    const index = {ArrowLeft:(i+count-1)%count, ArrowRight:(i+1)%count, Home:0, End:count-1}[e.key];
    if (index == null) return;
    e.preventDefault();tabs[index].focus();showPreview(index);
  });
});

const gallery = $('#inside');
function movePreview() {
  const top = gallery.getBoundingClientRect().top;
  const fraction = Math.min(1, Math.max(0, (innerHeight-top)/innerHeight));
  $('#full').style.transform = animate() ? `scale(${.84+.16*fraction})` : 'none';
}
window.addEventListener('scroll',movePreview,{passive:true});
window.addEventListener('resize',movePreview);
motion.addEventListener('click',movePreview);
reduced.addEventListener('change',movePreview);
inkBook($('#book'), motion);
movePreview();

// Leave text and download links visible even when the animation is skipped.
const reveal = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    reveal.unobserve(entry.target);
    if (!animate()) continue;
    entry.target.classList.add('entering');
  }
});
document.querySelectorAll('.intro h1,.lead,.reader,.panel-text h2,.demo-controls,#show-title,[role=tab],#guide-title,.faq details').forEach(el => reveal.observe(el));
motion.addEventListener('click', () => {
  if (!animate()) document.getAnimations().forEach(animation => animation.finish());
});
