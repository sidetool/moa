// Data only: MOA renders reviews with its existing title-page typography and controls.
// The host runs this hook only after the user expands the section; Korean excerpts are requested then.
moa.hooks.register('title.reviews', async ({mediaId,provider,selection}) => {
  if (!['tmdb','anilist'].includes(provider) || typeof moa.reviews?.list !== 'function') throw new Error('Reviews SDK unavailable');
  const result = await moa.reviews.list(provider,selection,{translate:true});
  if (!result || result.mediaId !== mediaId || result.provider !== provider) throw new Error('Title changed');
  return result;
}).catch(() => {});
