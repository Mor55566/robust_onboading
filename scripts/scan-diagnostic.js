(async()=>{
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const g=document.querySelector('[data-test-id="assignments-table"] [role="grid"]');
const SEL='[role="row"][aria-rowindex] [role="gridcell"][aria-colindex="2"] > a.black-text[href^="/assignment/"]';
const seen=new Set();
const col=()=>document.querySelectorAll(SEL).forEach(a=>seen.add(a.href));
g.scrollTop=0;g.dispatchEvent(new Event('scroll',{bubbles:true}));await sleep(500);
const step=Math.floor(g.clientHeight*0.5);
const log=[];let idle=0;
for(let i=0;i<400&&idle<4;i++){
  col();
  const atBottom=g.scrollTop+g.clientHeight>=g.scrollHeight-2;
  if(!atBottom){
    g.scrollTop=Math.min(g.scrollTop+step,g.scrollHeight);
    g.dispatchEvent(new Event('scroll',{bubbles:true}));
    await sleep(250);continue;
  }
  const sh0=g.scrollHeight,n0=seen.size;
  g.scrollTop=g.scrollHeight;g.dispatchEvent(new Event('scroll',{bubbles:true}));
  let t=0;while(t<8000&&g.scrollHeight===sh0){await sleep(250);t+=250;col();}
  await sleep(500);col();
  const grew=g.scrollHeight>sh0||seen.size>n0;
  log.push({bottom:true,waitedMs:t,sh0,sh1:g.scrollHeight,seen:seen.size,aria:g.getAttribute('aria-rowcount')});
  idle=grew?0:idle+1;
}
console.log(JSON.stringify({hrefs:seen.size,aria:g.getAttribute('aria-rowcount'),log}));
})();
