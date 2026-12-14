'use strict';

const $ = selector => document.querySelector(selector);
const site = location.hostname.match(/^([a-z\d-]+)\.github\.io$/i);
const project = location.pathname.split('/').filter(Boolean)[0];
if (site && /^[\w.-]+$/.test(project) && project !== 'index.html') {
  const repo = `https://github.com/${site[1]}/${project}`;
  const source = $('[data-project]');
  source.removeAttribute('download');
  source.href = repo;
  source.querySelector('span').textContent = 'GitHub';
  $('[data-notice]').href = `${repo}/blob/main/INSTALLER-NOTICES.txt`;
  $('[data-license]').href = `${repo}/blob/main/LICENSE`;
  $('[data-github]').href = repo;
  $('[data-github]').hidden = false;
}

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const motion = $('#motion');
const animate = () => motion.getAttribute('aria-pressed') !== 'true' && !reduced.matches;

const excerpt = $('#excerpt');
const chunks = [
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
  $('#read-state').textContent = restored ? `上次读到${names[index]}，从这里继续` : `${names[index]} · ${index === 0 ? '从头开始' : index === 1 ? '雨声从哪儿来？' : '试读到这里结束'}`;
  $('#next').firstChild.textContent = index === chunks.length - 1 ? '回到开头 ' : '读下一段 ';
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
const previews = [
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
