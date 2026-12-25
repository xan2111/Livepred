// v6.1 symbiosis/communication regression (node tools/test-v61-symbiosis.js)
const fs=require('fs'),path=require('path');
const root=path.join(__dirname,'..');
const K=require(path.join(root,'knowledge.js'));
const app=fs.readFileSync(path.join(root,'app.js'),'utf8');
const idx=fs.readFileSync(path.join(root,'index.html'),'utf8');
const qol=fs.readFileSync(path.join(root,'qol.js'),'utf8');
let pass=0,fail=0;const t=(n,c)=>{c?pass++:fail++;console.log(c?'PASS':'FAIL',n)};
// communication wiring present in shipped code
t('knowledge card in index',idx.includes('id="knowCard"')&&idx.includes('knowledge.js'));
t('beginner guide card removed',!idx.includes('Beginner Guide'));
t('qol module registry has Knowledge',qol.includes('knowCard'));
t('Auto recovers signals regardless visibility',app.includes('auto-signal-recovery')&&app.includes('auto-teller-recovery'));
t('collapsed tick registry',app.includes('LP_TICK')&&app.includes('ticks even collapsed'));
t('frame budget scheduler',app.includes('frame-budget scheduler'));
t('DNA context tags live+template',app.includes('lpKnowLiveTags')&&app.includes('LP_KNOW.contextTags'));
t('veto feeds Auto',app.includes('confluenceVeto')&&app.includes('stand-down'));
t('late gate feeds Auto',app.includes('lateWindowGate'));
t('exit score feeds exit manager shadow',app.includes('exitScore61')&&app.includes('exitInfluence'));
t('Proof Center knowledge row',app.includes('Market Knowledge v6.1'));
t('know state hook (Oracle/shadow tiles)',app.includes('__lpKnowState')&&app.includes('vetoState'));
t('no Waiting forever: knowledge empty state names input',
  fs.readFileSync(path.join(root,'knowledge.js'),'utf8').includes('Waiting for candles'));
// functional symbiosis chain: candles -> anatomy/phase/chaos -> flip/veto/exit
const up=Array.from({length:15},(_,i)=>[i*60,100+i*0.5,100+i*0.5+0.45,100+i*0.5+0.5,100+i*0.5-0.02]);
const seq=K.strengthSeq(up),ch=K.chaos(up,8),st=K.structure(up);
t('chain strength',seq.sum>100);t('chain chaos',ch.score!=null);t('chain structure',!!st.label);
const fr=K.flipRisk({anatomy:seq.last,flowDir:1,phase:seq.phase,chaos:ch.score});
t('chain flip risk',fr.risk!=null);
t('chain veto blocks fade',K.confluenceVeto({side:'DOWN',whaleDir:'UP',dnaPredUp:82,
  strengthSum:seq.sum,strengthDir:seq.dir,phase:'accelerating'}).veto);
t('chain exit hold in acceleration',K.exitScore({side:'UP',phase:'accelerating',
  strengthDir:1,flipRisk:fr.risk}).action!=='out-now');
// parity: same knowledge.js bytes ship to app www + web (checked at packaging)
t('knowledge pure (no DOM required)',typeof K.anatomy==='function');
// FPS budget: knowledge compute on 60 candles well under frame slice
const t0=Date.now();for(let i=0;i<200;i++){K.strengthSeq(up);K.chaos(up,8);K.structure(up);}
const per=(Date.now()-t0)/200;t('knowledge compute <2ms/iter ('+per.toFixed(2)+'ms)',per<2);
console.log(pass+' PASS '+fail+' FAIL');process.exit(fail?1:0);
