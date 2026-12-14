import stylesheet from 'katex/dist/katex.min.css?raw';
import ams from 'katex/dist/fonts/KaTeX_AMS-Regular.woff2?inline';
import caligraphicBold from 'katex/dist/fonts/KaTeX_Caligraphic-Bold.woff2?inline';
import caligraphic from 'katex/dist/fonts/KaTeX_Caligraphic-Regular.woff2?inline';
import frakturBold from 'katex/dist/fonts/KaTeX_Fraktur-Bold.woff2?inline';
import fraktur from 'katex/dist/fonts/KaTeX_Fraktur-Regular.woff2?inline';
import mainBold from 'katex/dist/fonts/KaTeX_Main-Bold.woff2?inline';
import mainBoldItalic from 'katex/dist/fonts/KaTeX_Main-BoldItalic.woff2?inline';
import mainItalic from 'katex/dist/fonts/KaTeX_Main-Italic.woff2?inline';
import main from 'katex/dist/fonts/KaTeX_Main-Regular.woff2?inline';
import mathBoldItalic from 'katex/dist/fonts/KaTeX_Math-BoldItalic.woff2?inline';
import mathItalic from 'katex/dist/fonts/KaTeX_Math-Italic.woff2?inline';
import sansBold from 'katex/dist/fonts/KaTeX_SansSerif-Bold.woff2?inline';
import sansItalic from 'katex/dist/fonts/KaTeX_SansSerif-Italic.woff2?inline';
import sans from 'katex/dist/fonts/KaTeX_SansSerif-Regular.woff2?inline';
import script from 'katex/dist/fonts/KaTeX_Script-Regular.woff2?inline';
import size1 from 'katex/dist/fonts/KaTeX_Size1-Regular.woff2?inline';
import size2 from 'katex/dist/fonts/KaTeX_Size2-Regular.woff2?inline';
import size3 from 'katex/dist/fonts/KaTeX_Size3-Regular.woff2?inline';
import size4 from 'katex/dist/fonts/KaTeX_Size4-Regular.woff2?inline';
import typewriter from 'katex/dist/fonts/KaTeX_Typewriter-Regular.woff2?inline';

const fonts: Record<string, string> = {
  'KaTeX_AMS-Regular': ams,
  'KaTeX_Caligraphic-Bold': caligraphicBold,
  'KaTeX_Caligraphic-Regular': caligraphic,
  'KaTeX_Fraktur-Bold': frakturBold,
  'KaTeX_Fraktur-Regular': fraktur,
  'KaTeX_Main-Bold': mainBold,
  'KaTeX_Main-BoldItalic': mainBoldItalic,
  'KaTeX_Main-Italic': mainItalic,
  'KaTeX_Main-Regular': main,
  'KaTeX_Math-BoldItalic': mathBoldItalic,
  'KaTeX_Math-Italic': mathItalic,
  'KaTeX_SansSerif-Bold': sansBold,
  'KaTeX_SansSerif-Italic': sansItalic,
  'KaTeX_SansSerif-Regular': sans,
  'KaTeX_Script-Regular': script,
  'KaTeX_Size1-Regular': size1,
  'KaTeX_Size2-Regular': size2,
  'KaTeX_Size3-Regular': size3,
  'KaTeX_Size4-Regular': size4,
  'KaTeX_Typewriter-Regular': typewriter,
};

export const mathStyles = stylesheet.replace(/src:url\(fonts\/(KaTeX_[\w-]+)\.woff2\)[^}]+/g, (_declaration, name: string) => {
  const uri = fonts[name];
  if (!uri?.startsWith('data:')) throw new Error(`缺少随包数学字体 ${name}。`);
  return `src:url("${uri}") format("woff2")`;
});
