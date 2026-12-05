import './desktop-pet-settings.css';

export function DesktopPetSettings() {
  return (
    <section className="desktop-pet-settings" aria-labelledby="desktop-pet-heading">
      <div className="pet-preview-card">
        <span className="pet-portrait" role="img" aria-label="轻喵坐姿" />
        <h1 id="desktop-pet-heading">轻喵</h1>
      </div>
    </section>
  );
}
