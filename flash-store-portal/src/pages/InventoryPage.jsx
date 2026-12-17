import { useEffect, useState, useCallback, useRef } from 'react';
import { storeApi } from '../services/api';
import PortalLayout from '../components/PortalLayout';

// 'One Size' is for one-size items such as caps; the customer app shows it as
// "One size · Adjustable" and selects it automatically.
const SIZE_OPTIONS = ['XS', 'S', 'M', 'L', 'XL', 'One Size'];
const MAX_PHOTOS = 5;
// Same limits the backend enforces (storeInventoryRoutes.js), checked here
// first so the owner hears about a wrong file before anything is sent.
const PHOTO_TYPES = ['image/jpeg', 'image/png'];
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

// Photos in order, cover first. `images` comes from the backend; before v47 is
// applied it is just the cover, and very old rows may only have image_url.
function photosOf(product) {
  if (Array.isArray(product.images)) return product.images;
  return product.image_url ? [product.image_url] : [];
}

function photoProblem(files) {
  if (files.length > MAX_PHOTOS) return `Choose at most ${MAX_PHOTOS} photos.`;
  if (files.some((f) => !PHOTO_TYPES.includes(f.type))) return 'Only JPG and PNG photos can be added.';
  if (files.some((f) => f.size > MAX_PHOTO_BYTES)) return 'Each photo must be 10 MB or smaller.';
  return null;
}

function stockSummary(product) {
  const entries = Object.entries(product.stock_by_size || {});
  return entries.length ? entries.map(([size, count]) => `${size}: ${count}`).join(', ') : 'no sizes set';
}

// What the owner confirms before switching. Making an item available with no
// stock is allowed (it shows as sold out), but the owner is warned first.
function comingSoonConfirmText(product, comingSoon) {
  const name = product.product_name;
  if (comingSoon) {
    return `Mark "${name}" as coming soon?\n\nCustomers will see it with a Coming soon label but can't buy it until you make it available. Stock stays as it is (${stockSummary(product)}).`;
  }
  const total = Object.values(product.stock_by_size || {}).reduce((sum, n) => sum + (Number(n) || 0), 0);
  const base = `Make "${name}" available now?\n\nCustomers can buy it straight away. Stock: ${stockSummary(product)}.`;
  return total === 0
    ? `${base}\n\nIt has no stock, so customers will see it as sold out. Set the stock first if it has arrived.`
    : base;
}

export default function InventoryPage() {
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [actioningId, setActioningId] = useState(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  // Coming soon is offered only when the backend says it is ready (it knows
  // the feature and v49 is applied). An older backend never sends it.
  const [comingSoon, setComingSoon] = useState({ ready: false, count: 0, limit: 100 });

  const loadProducts = useCallback(async () => {
    setError(null);
    try {
      const { products: rows, coming_soon_ready, coming_soon_count, coming_soon_limit } = await storeApi.getProducts();
      setProducts(rows);
      setComingSoon({
        ready: coming_soon_ready === true,
        count: Number(coming_soon_count) || 0,
        limit: Number(coming_soon_limit) || 100,
      });
    } catch (err) {
      // Same distinct access-denied state as Orders — an empty list here
      // must never be shown as "no products yet" when it actually means
      // "your role can't see this store's inventory at all."
      if (err.status === 403) {
        setAccessDenied(true);
        setError("Your role doesn't have inventory access.");
      } else {
        setError('Failed to load products.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadProducts(); }, [loadProducts]);

  // The product is created with its first photo (formData carries it); any
  // further photos are then added one at a time through the photos endpoint.
  // A photo that fails there does not undo the product: the owner is told
  // which part failed and can add it under Photos.
  async function handleAddProduct(formData, extraPhotos = []) {
    setError(null);
    let product;
    try {
      ({ product } = await storeApi.addProduct(formData));
    } catch (err) {
      // Same handling as handleEdit below. addProduct now validates price and
      // cost_price (OPEN_FOLLOWUPS #21) and answers with the same
      // { errors: [{ path, msg }] } shape, which api.js normalizes into
      // fieldErrors — but this branch only ever showed err.message, so a
      // rejected price read as the generic "Failed to add product." and the
      // owner had no way to tell which field was wrong.
      const detail = err.fieldErrors && Object.values(err.fieldErrors).join(' ');
      setError(detail || err.message || 'Failed to add product.');
      return;
    }
    setShowAddForm(false);

    const failures = [];
    for (const file of extraPhotos) {
      const photoData = new FormData();
      photoData.append('image', file);
      try {
        if (!product?.id) throw new Error('The product was added but could not be found');
        await storeApi.addPhoto(product.id, photoData);
      } catch (err) {
        failures.push(err.message || 'Upload failed');
      }
    }
    // Reload first: loadProducts clears the error banner when it starts.
    await loadProducts();
    if (failures.length) {
      const reason = failures[0].replace(/\.\s*$/, '');
      setError(
        `Product added. ${failures.length} of ${extraPhotos.length + 1} photos didn't upload: ${reason}. `
        + `Add ${failures.length === 1 ? 'it' : 'them'} under Photos.`,
      );
    }
  }

  async function handleComingSoon(product, wantComingSoon) {
    if (!window.confirm(comingSoonConfirmText(product, wantComingSoon))) return;
    setActioningId(product.id);
    setError(null);
    try {
      await storeApi.setComingSoon(product.id, wantComingSoon);
      await loadProducts();
    } catch (err) {
      // NOT_READY means the backend no longer offers the switch: reload so it
      // disappears. Reload first: loadProducts clears the error banner.
      if (err.status === 409 && err.code === 'COMING_SOON_NOT_READY') await loadProducts();
      setError(err.message || 'Failed to update the product.');
    } finally {
      setActioningId(null);
    }
  }

  async function handleStockChange(productId, size, newCount) {
    const product = products.find((p) => p.id === productId);
    if (!product) return;
    const seen = product.stock_by_size || {};
    const updatedStock = { ...seen, [size]: newCount };
    setActioningId(productId);
    setError(null);
    try {
      // `seen` is what this page loaded. If a customer bought one (or another
      // tab edited stock) since then, the backend refuses with 409 instead of
      // silently overwriting the sale.
      await storeApi.updateStock(productId, updatedStock, seen);
      await loadProducts();
    } catch (err) {
      if (err.status === 409 && err.code === 'STOCK_CHANGED') {
        // Reload first: loadProducts clears the error banner when it starts.
        await loadProducts();
        setError('Stock changed, reload: the latest numbers are now shown. Please enter your change again.');
      } else {
        setError(err.message || 'Failed to update stock.');
      }
    } finally {
      setActioningId(null);
    }
  }

  // Every photo change reloads the list afterwards, so the order shown is
  // always the order the backend stored. A 409 means the photos changed in
  // another tab (or v47 is not applied yet); the reload shows the truth.
  async function runPhotoAction(productId, action, fallbackMessage) {
    setActioningId(productId);
    setError(null);
    try {
      await action();
      await loadProducts();
    } catch (err) {
      // Reload first: loadProducts clears the error banner when it starts.
      if (err.status === 409) await loadProducts();
      setError(err.message || fallbackMessage);
    } finally {
      setActioningId(null);
    }
  }

  function handleAddPhoto(productId, file) {
    const product = products.find((p) => p.id === productId);
    const formData = new FormData();
    formData.append('image', file);
    // The first photo goes through the cover endpoint, which works whether or
    // not v47 is applied; later photos are appended. The first one says the
    // page saw no photo, so it can't replace one another tab just added.
    const first = !product || photosOf(product).length === 0;
    if (first) formData.append('expected_empty', 'true');
    return runPhotoAction(
      productId,
      () => (first ? storeApi.updateProductImage(productId, formData) : storeApi.addPhoto(productId, formData)),
      'Failed to add photo.',
    );
  }

  function handleReorderPhotos(productId, imageUrls) {
    const product = products.find((p) => p.id === productId);
    const seen = product ? photosOf(product) : undefined;
    return runPhotoAction(productId, () => storeApi.updatePhotos(productId, imageUrls, seen), 'Failed to update photos.');
  }

  // Replaces the cover in place (the cover endpoint works whether or not v47
  // is applied, so the cover can always be changed).
  function handleReplaceCover(productId, file) {
    const product = products.find((p) => p.id === productId);
    const formData = new FormData();
    formData.append('image', file);
    // The cover the owner saw: if another tab changed it meanwhile, the
    // backend refuses (409) instead of replacing a different photo.
    const cover = product ? photosOf(product)[0] : null;
    if (cover) formData.append('expected_cover', cover);
    return runPhotoAction(productId, () => storeApi.updateProductImage(productId, formData), 'Failed to update image.');
  }

  async function handleDeactivate(productId) {
    setActioningId(productId);
    setError(null);
    try {
      await storeApi.deactivateProduct(productId);
      await loadProducts();
    } catch (err) {
      setError(err.message || 'Failed to deactivate product.');
    } finally {
      setActioningId(null);
    }
  }

  async function handleReactivate(productId) {
    setActioningId(productId);
    setError(null);
    try {
      await storeApi.reactivateProduct(productId);
      await loadProducts();
    } catch (err) {
      setError(err.message || 'Failed to reactivate product.');
    } finally {
      setActioningId(null);
    }
  }

  // Only the fields the owner actually changed are sent. The backend treats an
  // absent key as "leave it alone", so submitting the whole form would blank
  // every optional column the form does not render.
  async function handleEdit(productId, fields) {
    if (Object.keys(fields).length === 0) {
      setEditingId(null);
      return;
    }
    setActioningId(productId);
    setError(null);
    try {
      await storeApi.updateProduct(productId, fields);
      setEditingId(null);
      await loadProducts();
    } catch (err) {
      // A validation failure arrives as per-field messages (api.js normalizes
      // the backend's { errors: [{ path, msg }] }). Surfacing only "Failed to
      // update" would hide which field was actually rejected, and the owner
      // would have no way to tell a bad price from a bad name.
      const detail = err.fieldErrors && Object.values(err.fieldErrors).join(' ');
      setError(detail || err.message || 'Failed to update product.');
    } finally {
      setActioningId(null);
    }
  }

  const activeProducts = products.filter((p) => p.is_active);
  const inactiveProducts = products.filter((p) => !p.is_active);

  return (
    <PortalLayout>
      <div className="inventory-header-row">
        <h1>Inventory</h1>
        {!accessDenied && (
          <button onClick={() => setShowAddForm((v) => !v)}>{showAddForm ? 'Cancel' : 'Add Product'}</button>
        )}
      </div>
      {error && <p className="form-error">{error}</p>}

      {showAddForm && <AddProductForm onSubmit={handleAddProduct} comingSoonReady={comingSoon.ready} />}

      {loading ? (
        <p>Loading…</p>
      ) : accessDenied ? null : (
        <>
          <section>
            <h2>Active Products ({activeProducts.length})</h2>
            {comingSoon.ready && (
              <p className="coming-soon-count">
                Coming soon: {comingSoon.count} of {comingSoon.limit} (deactivated products count too)
              </p>
            )}
            {activeProducts.length === 0 ? (
              <p>No active products.</p>
            ) : (
              activeProducts.map((product) => (
                <ProductRow
                  key={product.id}
                  product={product}
                  actioning={actioningId === product.id}
                  editing={editingId === product.id}
                  onStockChange={handleStockChange}
                  onAddPhoto={handleAddPhoto}
                  onReorderPhotos={handleReorderPhotos}
                  onReplaceCover={handleReplaceCover}
                  onDeactivate={handleDeactivate}
                  onComingSoon={comingSoon.ready ? handleComingSoon : null}
                  onEditToggle={() => setEditingId(editingId === product.id ? null : product.id)}
                  onEditSubmit={handleEdit}
                />
              ))
            )}
          </section>

          {inactiveProducts.length > 0 && (
            <section>
              <h2>Deactivated ({inactiveProducts.length})</h2>
              {inactiveProducts.map((product) => (
                <ProductRow
                  key={product.id}
                  product={product}
                  actioning={actioningId === product.id}
                  onReactivate={handleReactivate}
                  readOnly
                />
              ))}
            </section>
          )}
        </>
      )}
    </PortalLayout>
  );
}

function ProductRow({
  product, actioning, onStockChange, onAddPhoto, onReorderPhotos, onReplaceCover, onDeactivate, readOnly,
  editing, onEditToggle, onEditSubmit, onReactivate, onComingSoon,
}) {
  const stock = product.stock_by_size || {};
  const photos = photosOf(product);
  const cover = photos[0];
  const [managingPhotos, setManagingPhotos] = useState(false);

  return (
    <div className="product-row">
      {cover ? (
        <img src={cover} alt={product.product_name} className="product-thumb" />
      ) : (
        <div className="product-thumb product-thumb-empty">No image</div>
      )}
      <div className="product-row-main">
        <strong>{product.product_name}</strong>
        {product.coming_soon === true && <span className="coming-soon-badge">Coming soon</span>}
        <span>{product.brand || product.category || ''}</span>
        <span>R{Number(product.price).toFixed(2)}</span>
      </div>
      <div className="product-row-stock">
        {Object.keys(stock).length === 0 ? (
          <span className="stock-empty">No sizes set</span>
        ) : (
          Object.entries(stock).map(([size, count]) => (
            <label key={size} className="stock-field">
              {size}
              <input
                type="number"
                min="0"
                value={count}
                disabled={readOnly || actioning}
                onChange={(e) => onStockChange(product.id, size, Number(e.target.value))}
              />
            </label>
          ))
        )}
      </div>
      {!readOnly && (
        actioning ? <span>Working…</span> : (
          <div className="product-row-actions">
            <button className="btn-secondary" onClick={onEditToggle}>
              {editing ? 'Cancel' : 'Edit Details'}
            </button>
            <button className="btn-secondary" onClick={() => setManagingPhotos((v) => !v)}>
              {managingPhotos ? 'Done' : `Photos (${photos.length}/${MAX_PHOTOS})`}
            </button>
            {onComingSoon && (
              <button className="btn-secondary" onClick={() => onComingSoon(product, product.coming_soon !== true)}>
                {product.coming_soon === true ? 'Make available now' : 'Mark as coming soon'}
              </button>
            )}
            <button className="btn-deactivate" onClick={() => onDeactivate(product.id)}>Deactivate</button>
          </div>
        )
      )}
      {/* A deactivated product keeps its stock inputs disabled — reactivating
          is the only action that makes sense until it is back in the catalog. */}
      {readOnly && onReactivate && (
        actioning ? <span>Working…</span> : (
          <div className="product-row-actions">
            <button className="btn-secondary" onClick={() => onReactivate(product.id)}>Reactivate</button>
          </div>
        )
      )}
      {editing && !actioning && (
        <EditProductForm product={product} onSubmit={onEditSubmit} />
      )}
      {managingPhotos && !readOnly && (
        <PhotoManager
          product={product}
          photos={photos}
          busy={actioning}
          onAdd={(file) => onAddPhoto(product.id, file)}
          onReorder={(urls) => onReorderPhotos(product.id, urls)}
          onReplaceCover={(file) => onReplaceCover(product.id, file)}
        />
      )}
    </div>
  );
}

// Up to MAX_PHOTOS photos; the first is the cover customers see on Home.
// Every change sends the whole new order, and a removed photo is simply left
// out. The backend only accepts photos the product already has.
function PhotoManager({ product, photos, busy, onAdd, onReorder, onReplaceCover }) {
  const fileInputRef = useRef(null);
  const coverInputRef = useRef(null);
  const full = photos.length >= MAX_PHOTOS;

  function move(index, delta) {
    const next = [...photos];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item);
    onReorder(next);
  }

  function handleFileSelected(e) {
    const file = e.target.files?.[0];
    if (file) onAdd(file);
    e.target.value = '';
  }

  function handleCoverSelected(e) {
    const file = e.target.files?.[0];
    if (file) onReplaceCover(file);
    e.target.value = '';
  }

  return (
    <div className="photo-manager" aria-label={`Photos of ${product.product_name}`}>
      <ol className="photo-list">
        {photos.map((url, i) => (
          <li key={url} className="photo-item">
            <img src={url} alt={`${product.product_name} photo ${i + 1}`} className="photo-thumb" />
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
                disabled={busy}
                aria-label={`Remove photo ${i + 1}`}
                onClick={() => onReorder(photos.filter((_, j) => j !== i))}
              >Remove</button>
              {i === 0 && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  aria-label="Replace cover photo"
                  onClick={() => coverInputRef.current?.click()}
                >Replace</button>
              )}
            </div>
          </li>
        ))}
      </ol>
      <input
        type="file"
        accept="image/jpeg,image/png"
        ref={fileInputRef}
        style={{ display: 'none' }}
        data-testid={`photo-input-${product.id}`}
        onChange={handleFileSelected}
      />
      <input
        type="file"
        accept="image/jpeg,image/png"
        ref={coverInputRef}
        style={{ display: 'none' }}
        data-testid={`cover-input-${product.id}`}
        onChange={handleCoverSelected}
      />
      <button
        type="button"
        className="btn-secondary"
        disabled={busy || full}
        onClick={() => fileInputRef.current?.click()}
      >
        {full ? `${MAX_PHOTOS} photos (the most allowed)` : 'Add photo'}
      </button>
      <p className="photo-hint">The first photo is the cover. JPG or PNG, up to 5 photos.</p>
    </div>
  );
}

// Seeded from the product's current values so the owner edits what they see,
// and submits only what actually changed — an untouched field is left out of
// the request entirely rather than re-sent, which keeps a no-op edit from
// showing up in the audit trail as a price change.
function EditProductForm({ product, onSubmit }) {
  const [fields, setFields] = useState({
    product_name: product.product_name ?? '',
    price: String(product.price ?? ''),
    category: product.category ?? '',
    brand: product.brand ?? '',
    description: product.description ?? '',
  });

  const set = (key) => (e) => setFields((f) => ({ ...f, [key]: e.target.value }));

  function handleSubmit(e) {
    e.preventDefault();
    const changed = {};
    for (const [key, value] of Object.entries(fields)) {
      const original = key === 'price' ? String(product.price ?? '') : (product[key] ?? '');
      if (value !== original) changed[key] = value;
    }
    onSubmit(product.id, changed);
  }

  return (
    <form className="add-product-form" onSubmit={handleSubmit}>
      <label>Name<input value={fields.product_name} onChange={set('product_name')} minLength={2} maxLength={200} required /></label>
      <label>Price (R)<input type="number" min="0.01" step="0.01" max="100000" value={fields.price} onChange={set('price')} required /></label>
      <label>Category<input value={fields.category} onChange={set('category')} maxLength={100} /></label>
      <label>Brand<input value={fields.brand} onChange={set('brand')} maxLength={100} /></label>
      <label>Description<textarea value={fields.description} onChange={set('description')} maxLength={2000} /></label>
      <button type="submit">Save Changes</button>
    </form>
  );
}

// Several sizes, each with its starting stock; a description; up to 5 photos
// (the first becomes the cover and is sent with the product, the rest are
// added right after); and, when the backend is ready, "Coming soon".
function AddProductForm({ onSubmit, comingSoonReady }) {
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [category, setCategory] = useState('');
  const [brand, setBrand] = useState('');
  const [description, setDescription] = useState('');
  const [sizeRows, setSizeRows] = useState([{ size: SIZE_OPTIONS[2], stock: '0' }]);
  const [photos, setPhotos] = useState([]);
  const [photoError, setPhotoError] = useState(null);
  const [comingSoon, setComingSoon] = useState(false);

  const updateRow = (index, key) => (e) => setSizeRows((rows) => rows.map((row, i) => (
    i === index ? { ...row, [key]: e.target.value } : row
  )));
  const unusedSizes = (rows) => SIZE_OPTIONS.filter((s) => !rows.some((row) => row.size === s));

  function addSizeRow() {
    setSizeRows((rows) => {
      const next = unusedSizes(rows)[0];
      return next ? [...rows, { size: next, stock: '0' }] : rows;
    });
  }

  function handlePhotosSelected(e) {
    const files = Array.from(e.target.files || []);
    setPhotoError(photoProblem(files));
    setPhotos(files);
  }

  function handleSubmit(e) {
    e.preventDefault();
    if (photoError) return;
    const formData = new FormData();
    formData.append('product_name', name);
    formData.append('price', price);
    if (category) formData.append('category', category);
    if (brand) formData.append('brand', brand);
    if (description.trim()) formData.append('description', description.trim());
    formData.append('sizes', JSON.stringify(sizeRows.map((row) => row.size)));
    formData.append('stock_by_size', JSON.stringify(
      Object.fromEntries(sizeRows.map((row) => [row.size, Number(row.stock) || 0])),
    ));
    if (photos[0]) formData.append('image', photos[0]);
    // Sent only when ticked: an ordinary product is created exactly as before.
    if (comingSoonReady && comingSoon) formData.append('coming_soon', 'true');
    onSubmit(formData, photos.slice(1));
  }

  return (
    <form className="add-product-form" onSubmit={handleSubmit}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      {/* min 0.01, not 0: the server rejects a zero price (a zero-price item
          would hand a customer free goods), and v40's CHECK (price > 0) makes
          it impossible at the database level. Matching the bound here means the
          browser catches it before a round trip, same as EditProductForm. */}
      <label>Price (R)<input type="number" min="0.01" max="100000" step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} required /></label>
      <label>Category<input value={category} onChange={(e) => setCategory(e.target.value)} /></label>
      <label>Brand<input value={brand} onChange={(e) => setBrand(e.target.value)} /></label>
      <label>Description<textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} /></label>
      {sizeRows.map((row, i) => {
        // Each size once: a row offers its own size plus the ones not taken.
        const options = SIZE_OPTIONS.filter((s) => s === row.size || !sizeRows.some((r) => r.size === s));
        const n = i + 1;
        return (
          <div key={i} className="size-row">
            <label>
              {i === 0 ? 'Size' : `Size ${n}`}
              <select value={row.size} onChange={updateRow(i, 'size')}>
                {options.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
            <label>
              {i === 0 ? 'Initial stock' : `Initial stock (size ${n})`}
              <input type="number" min="0" value={row.stock} onChange={updateRow(i, 'stock')} />
            </label>
            {i > 0 && (
              <button
                type="button"
                className="btn-secondary"
                aria-label={`Remove size ${n}`}
                onClick={() => setSizeRows((rows) => rows.filter((_, j) => j !== i))}
              >Remove</button>
            )}
          </div>
        );
      })}
      <button
        type="button"
        className="btn-secondary"
        disabled={unusedSizes(sizeRows).length === 0}
        onClick={addSizeRow}
      >Add another size</button>
      <label>
        Photos (optional, up to {MAX_PHOTOS})
        <input type="file" accept="image/jpeg,image/png" multiple onChange={handlePhotosSelected} />
      </label>
      {photoError ? (
        <p className="form-error">{photoError}</p>
      ) : photos.length > 0 && (
        <p className="photo-hint">
          {photos.length} {photos.length === 1 ? 'photo' : 'photos'} chosen. The first is the cover. JPG or PNG, up to 10 MB each.
        </p>
      )}
      {comingSoonReady && (
        <label className="coming-soon-toggle">
          <input type="checkbox" checked={comingSoon} onChange={(e) => setComingSoon(e.target.checked)} />
          Coming soon: customers can see it but can&apos;t buy it yet
        </label>
      )}
      <button type="submit" disabled={Boolean(photoError)}>Add</button>
    </form>
  );
}
