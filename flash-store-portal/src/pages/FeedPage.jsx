import { useEffect, useState, useCallback, useRef } from 'react';
import { storeApi } from '../services/api';
import PortalLayout from '../components/PortalLayout';

// Feed phase 1, PR 4: the store's own Feed posts (owner and store_manager,
// decision 1). The backend (/api/store-feed) is the real boundary for every
// rule below; the page checks the same limits first so the owner hears about
// a wrong file or too many products before anything is uploaded.
//
// Stores can prepare posts while the Feed is off for customers; the banner
// says which it is (feed_live from the list).

// Same limits as the backend (StoreFeedPost.MAX_POST_PHOTOS / MAX_POST_PRODUCTS,
// feedText CAPTION_MAX, upload.js): 5 photos, 6 products, 500 characters,
// JPG or PNG up to 10 MB each.
const MAX_PHOTOS = 5;
const MAX_PRODUCTS = 6;
const CAPTION_MAX = 500;
const PHOTO_TYPES = ['image/jpeg', 'image/png'];
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

function photoProblem(files, room = MAX_PHOTOS) {
  if (files.length > room) return `Choose at most ${room} ${room === 1 ? 'photo' : 'photos'}.`;
  if (files.some((f) => !PHOTO_TYPES.includes(f.type))) return 'Only JPG and PNG photos can be added.';
  if (files.some((f) => f.size > MAX_PHOTO_BYTES)) return 'Each photo must be 10 MB or smaller.';
  return null;
}

function postDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleString('en-ZA', { dateStyle: 'medium', timeStyle: 'short' });
}

const sameIds = (a, b) => a.length === b.length && a.every((id) => b.includes(id));

export default function FeedPage() {
  const [posts, setPosts] = useState([]);
  const [pages, setPages] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [feedLive, setFeedLive] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [actioningId, setActioningId] = useState(null);
  const [showNewForm, setShowNewForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  // The store's products for tagging. Optional: if they can't be loaded, a
  // post can still be made without products.
  const [products, setProducts] = useState([]);
  const [productsError, setProductsError] = useState(null);

  // Reloads every page already shown, so an edit lower down the list doesn't
  // collapse the list back to the first page.
  const loadPosts = useCallback(async (pageCount = 1) => {
    setError(null);
    try {
      const results = await Promise.all(
        Array.from({ length: pageCount }, (_, i) => storeApi.getFeedPosts(i + 1)),
      );
      const seen = new Set();
      const rows = [];
      for (const result of results) {
        for (const post of result.posts || []) {
          if (!seen.has(post.id)) {
            seen.add(post.id);
            rows.push(post);
          }
        }
      }
      setPosts(rows);
      setPages(pageCount);
      setHasMore(results[results.length - 1]?.hasMore === true);
      setFeedLive(results[0]?.feed_live === true);
    } catch (err) {
      // An empty list must never read as "no posts yet" when it means "your
      // role can't use the Feed" (same as Inventory).
      if (err.status === 403) {
        setAccessDenied(true);
        setError("Your role doesn't have Feed access.");
      } else {
        setError('Failed to load your posts.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadPosts(1); }, [loadPosts]);

  useEffect(() => {
    storeApi.getProducts()
      .then(({ products: rows }) => setProducts((rows || []).filter((p) => p.is_active)))
      .catch(() => setProductsError("Your products couldn't be loaded, so none can be tagged right now."));
  }, []);

  const reload = () => loadPosts(pages);

  // The post is created with its first photo; any further photos are then
  // added one at a time. A photo that fails there does not undo the post: the
  // owner is told and can add it under Photos.
  async function handleCreate({ photos, caption, productIds }) {
    setError(null);
    const formData = new FormData();
    formData.append('image', photos[0]);
    if (caption.trim()) formData.append('caption', caption.trim());
    if (productIds.length) formData.append('product_ids', JSON.stringify(productIds));
    let post;
    try {
      ({ post } = await storeApi.createFeedPost(formData));
    } catch (err) {
      setError(err.message || 'Failed to create the post.');
      return false;
    }
    setShowNewForm(false);

    const extra = photos.slice(1);
    const failures = [];
    for (const file of extra) {
      const photoData = new FormData();
      photoData.append('image', file);
      try {
        if (!post?.id) throw new Error('The post was created but could not be found');
        await storeApi.addFeedPhoto(post.id, photoData);
      } catch (err) {
        failures.push(err.message || 'Upload failed');
      }
    }
    // Reload first: loadPosts clears the error banner when it starts.
    await loadPosts(pages);
    if (failures.length) {
      const reason = failures[0].replace(/\.\s*$/, '');
      setError(
        `Post created. ${failures.length} of ${photos.length} photos didn't upload: ${reason}. `
        + `Add ${failures.length === 1 ? 'it' : 'them'} under Photos.`,
      );
    }
    return true;
  }

  // Every change reloads afterwards, so what is shown is what the backend
  // stored. A 404 or 409 (deleted or removed by Flash, or the photos changed
  // in another tab) reloads too, so the page shows the truth.
  async function runAction(postId, action, fallbackMessage) {
    setActioningId(postId);
    setError(null);
    try {
      await action();
      await reload();
      return true;
    } catch (err) {
      // Reload first: loadPosts clears the error banner when it starts.
      if (err.status === 404 || err.status === 409) await reload();
      setError(err.message || fallbackMessage);
      return false;
    } finally {
      setActioningId(null);
    }
  }

  async function handleEdit(post, fields) {
    if (Object.keys(fields).length === 0) {
      setEditingId(null);
      return;
    }
    const ok = await runAction(post.id, () => storeApi.updateFeedPost(post.id, fields), 'Failed to save the post.');
    if (ok) setEditingId(null);
  }

  function handleAddPhoto(post, file) {
    const formData = new FormData();
    formData.append('image', file);
    return runAction(post.id, () => storeApi.addFeedPhoto(post.id, formData), 'Failed to add the photo.');
  }

  function handleSetPhotos(post, imageUrls) {
    return runAction(
      post.id,
      () => storeApi.updateFeedPhotos(post.id, imageUrls, post.photos),
      'Failed to update the photos.',
    );
  }

  function handleDelete(post) {
    const confirmed = window.confirm(
      'Delete this post?\n\nCustomers will no longer see it, and it can\'t be undone.',
    );
    if (!confirmed) return null;
    return runAction(post.id, () => storeApi.deleteFeedPost(post.id), 'Failed to delete the post.');
  }

  return (
    <PortalLayout>
      <div className="inventory-header-row">
        <h1>Feed</h1>
        {!accessDenied && !loading && (
          <button onClick={() => setShowNewForm((v) => !v)}>{showNewForm ? 'Cancel' : 'New post'}</button>
        )}
      </div>

      {feedLive === false && (
        <div className="feed-banner" role="status">
          <strong>The Feed isn&apos;t live yet.</strong> Customers can&apos;t see posts until Flash switches
          the Feed on. You can prepare your posts now.
        </div>
      )}
      {feedLive === true && (
        <div className="feed-banner feed-banner-live" role="status">
          <strong>The Feed is live.</strong> Customers see your posts in the Flash app.
        </div>
      )}

      {error && <p className="form-error">{error}</p>}

      {showNewForm && (
        <NewPostForm
          products={products}
          productsError={productsError}
          feedLive={feedLive === true}
          onSubmit={handleCreate}
        />
      )}

      {loading ? (
        <p>Loading…</p>
      ) : accessDenied ? null : (
        <section>
          <h2>Your posts ({posts.length}{hasMore ? '+' : ''})</h2>
          {posts.length === 0 ? (
            <p>No posts yet. Show customers what&apos;s new: a post has 1 to {MAX_PHOTOS} photos, a caption and up to {MAX_PRODUCTS} of your products.</p>
          ) : (
            posts.map((post) => (
              <PostCard
                key={post.id}
                post={post}
                products={products}
                actioning={actioningId === post.id}
                editing={editingId === post.id}
                onEditToggle={() => setEditingId(editingId === post.id ? null : post.id)}
                onEditSubmit={handleEdit}
                onAddPhoto={handleAddPhoto}
                onSetPhotos={handleSetPhotos}
                onDelete={handleDelete}
              />
            ))
          )}
          {hasMore && (
            <button type="button" className="btn-secondary" onClick={() => loadPosts(pages + 1)}>
              Load more
            </button>
          )}
        </section>
      )}
    </PortalLayout>
  );
}

function PostCard({
  post, products, actioning, editing, onEditToggle, onEditSubmit, onAddPhoto, onSetPhotos, onDelete,
}) {
  const [managingPhotos, setManagingPhotos] = useState(false);
  const photos = post.photos || [];
  const cover = photos[0] || post.image_url;
  const removed = post.removed_by_admin === true;

  return (
    <article className="product-row feed-post" aria-label={`Post from ${postDate(post.created_at)}`}>
      {cover ? (
        <img src={cover} alt="Post cover" className="product-thumb" />
      ) : (
        <div className="product-thumb product-thumb-empty">No image</div>
      )}
      <div className="product-row-main">
        {removed && <span className="feed-removed-badge">Removed by Flash</span>}
        <span className="feed-post-caption">{post.caption || <em>No caption</em>}</span>
        <span className="feed-post-meta">
          {postDate(post.created_at)} · {photos.length} {photos.length === 1 ? 'photo' : 'photos'}
          {' · '}{post.likes_count || 0} {post.likes_count === 1 ? 'like' : 'likes'}
          {' · '}{post.comments_count || 0} {post.comments_count === 1 ? 'comment' : 'comments'}
        </span>
        {post.products?.length > 0 && (
          <ul className="feed-post-products" aria-label="Tagged products">
            {post.products.map((p) => (
              <li key={p.id} className="feed-product-chip">
                {p.product_name} · R{Number(p.price).toFixed(2)}
                {p.coming_soon && <span className="coming-soon-badge">Coming soon</span>}
                {!p.is_active && <span className="feed-chip-note">deactivated, customers don&apos;t see it</span>}
              </li>
            ))}
          </ul>
        )}
        {removed && (
          <p className="feed-removed-note">
            Flash removed this post, so customers no longer see it and it can&apos;t be changed. You can delete it.
          </p>
        )}
      </div>
      {actioning ? <span>Working…</span> : (
        <div className="product-row-actions">
          {!removed && (
            <>
              <button className="btn-secondary" onClick={onEditToggle}>{editing ? 'Cancel' : 'Edit'}</button>
              <button className="btn-secondary" onClick={() => setManagingPhotos((v) => !v)}>
                {managingPhotos ? 'Done' : `Photos (${photos.length}/${MAX_PHOTOS})`}
              </button>
            </>
          )}
          <button className="btn-deactivate" onClick={() => onDelete(post)}>Delete</button>
        </div>
      )}
      {editing && !removed && !actioning && (
        <EditPostForm post={post} products={products} onSubmit={onEditSubmit} />
      )}
      {managingPhotos && !removed && (
        <PostPhotos
          photos={photos}
          busy={actioning}
          onAdd={(file) => onAddPhoto(post, file)}
          onSet={(urls) => onSetPhotos(post, urls)}
        />
      )}
    </article>
  );
}

// Up to MAX_PHOTOS photos; the first is the cover. Every change sends the
// whole new order; a removed photo is simply left out. A post keeps at least
// one photo, so the last one can't be removed (delete the post instead).
function PostPhotos({ photos, busy, onAdd, onSet }) {
  const fileInputRef = useRef(null);
  const [fileError, setFileError] = useState(null);
  const full = photos.length >= MAX_PHOTOS;

  function move(index, delta) {
    const next = [...photos];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item);
    onSet(next);
  }

  function handleFileSelected(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const problem = photoProblem([file], 1);
    setFileError(problem);
    if (!problem) onAdd(file);
  }

  return (
    <div className="photo-manager" aria-label="Photos of this post">
      <ol className="photo-list">
        {photos.map((url, i) => (
          <li key={url} className="photo-item">
            <img src={url} alt={`Post photo ${i + 1}`} className="photo-thumb" />
            {i === 0 && <span className="photo-cover-badge">Cover</span>}
            <div className="photo-item-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || i === 0}
                aria-label={`Move photo ${i + 1} left`}
                onClick={() => move(i, -1)}
              >←</button>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || i === photos.length - 1}
                aria-label={`Move photo ${i + 1} right`}
                onClick={() => move(i, 1)}
              >→</button>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || photos.length === 1}
                aria-label={`Remove photo ${i + 1}`}
                title={photos.length === 1 ? 'A post needs at least one photo.' : undefined}
                onClick={() => onSet(photos.filter((_, j) => j !== i))}
              >Remove</button>
            </div>
          </li>
        ))}
      </ol>
      <input
        type="file"
        accept="image/jpeg,image/png"
        ref={fileInputRef}
        style={{ display: 'none' }}
        data-testid="post-photo-input"
        onChange={handleFileSelected}
      />
      <button
        type="button"
        className="btn-secondary"
        disabled={busy || full}
        onClick={() => fileInputRef.current?.click()}
      >
        {full ? `${MAX_PHOTOS} photos (the most allowed)` : 'Add photo'}
      </button>
      {fileError && <p className="form-error">{fileError}</p>}
      <p className="photo-hint">The first photo is the cover. JPG or PNG, up to 10 MB each, up to {MAX_PHOTOS} photos.</p>
    </div>
  );
}

// Ticks the store's products to tag (up to MAX_PRODUCTS). A product already
// tagged but since deactivated is still listed so it can be unticked; the
// backend refuses to save a post that still tags one.
function ProductPicker({ products, selected, onChange, extra = [], productsError }) {
  const options = [...products, ...extra.filter((p) => !products.some((q) => q.id === p.id))];
  const full = selected.length >= MAX_PRODUCTS;

  function toggle(id) {
    onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  }

  return (
    <fieldset className="feed-product-picker">
      <legend>Products (optional, up to {MAX_PRODUCTS}): {selected.length} chosen</legend>
      {productsError && <p className="form-error">{productsError}</p>}
      {options.length === 0 && !productsError && <p className="photo-hint">You have no active products to tag.</p>}
      {options.map((p) => {
        const checked = selected.includes(p.id);
        const inactive = p.is_active === false;
        return (
          <label key={p.id} className="feed-product-option">
            <input
              type="checkbox"
              checked={checked}
              disabled={!checked && (full || inactive)}
              onChange={() => toggle(p.id)}
            />
            {p.product_name} · R{Number(p.price).toFixed(2)}
            {p.coming_soon === true && <span className="coming-soon-badge">Coming soon</span>}
            {inactive && <span className="feed-chip-note">deactivated: untick it to save</span>}
          </label>
        );
      })}
    </fieldset>
  );
}

function CaptionField({ value, onChange }) {
  return (
    <label className="feed-caption-field">
      Caption (optional)
      <textarea value={value} onChange={(e) => onChange(e.target.value)} maxLength={CAPTION_MAX} rows={3} />
      <span className="photo-hint">{value.length}/{CAPTION_MAX}. No links. Keep it friendly.</span>
    </label>
  );
}

function NewPostForm({ products, productsError, feedLive, onSubmit }) {
  const [photos, setPhotos] = useState([]);
  const [photoError, setPhotoError] = useState(null);
  const [caption, setCaption] = useState('');
  const [productIds, setProductIds] = useState([]);
  const [submitting, setSubmitting] = useState(false);

  function handlePhotosSelected(e) {
    const files = Array.from(e.target.files || []);
    setPhotoError(files.length === 0 ? null : photoProblem(files));
    setPhotos(files);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (photos.length === 0) {
      setPhotoError('Choose at least one photo.');
      return;
    }
    if (photoError) return;
    setSubmitting(true);
    const ok = await onSubmit({ photos, caption, productIds });
    // On success the form closes; on failure keep what was entered.
    if (!ok) setSubmitting(false);
  }

  return (
    <form className="add-product-form feed-post-form" onSubmit={handleSubmit} aria-label="New post">
      <label>
        Photos (1 to {MAX_PHOTOS}, the first is the cover)
        <input type="file" accept="image/jpeg,image/png" multiple onChange={handlePhotosSelected} />
      </label>
      {photoError ? (
        <p className="form-error">{photoError}</p>
      ) : photos.length > 0 && (
        <p className="photo-hint">
          {photos.length} {photos.length === 1 ? 'photo' : 'photos'} chosen. JPG or PNG, up to 10 MB each.
        </p>
      )}
      <CaptionField value={caption} onChange={setCaption} />
      <ProductPicker products={products} selected={productIds} onChange={setProductIds} productsError={productsError} />
      <p className="photo-hint">
        {feedLive ? 'Customers see the post as soon as you post it.' : 'Customers see the post once the Feed is live.'}
      </p>
      <button type="submit" disabled={submitting || Boolean(photoError)}>{submitting ? 'Posting…' : 'Post'}</button>
    </form>
  );
}

// Seeded from the post; only what changed is sent (the backend treats a
// missing key as "leave it alone").
function EditPostForm({ post, products, onSubmit }) {
  const original = (post.products || []).map((p) => p.id);
  const [caption, setCaption] = useState(post.caption ?? '');
  const [productIds, setProductIds] = useState(original);

  function handleSubmit(e) {
    e.preventDefault();
    const fields = {};
    if (caption.trim() !== (post.caption ?? '')) fields.caption = caption.trim();
    if (!sameIds(productIds, original)) fields.product_ids = productIds;
    onSubmit(post, fields);
  }

  return (
    <form className="add-product-form feed-post-form" onSubmit={handleSubmit} aria-label="Edit post">
      <CaptionField value={caption} onChange={setCaption} />
      <ProductPicker products={products} selected={productIds} onChange={setProductIds} extra={post.products || []} />
      <button type="submit">Save changes</button>
    </form>
  );
}
