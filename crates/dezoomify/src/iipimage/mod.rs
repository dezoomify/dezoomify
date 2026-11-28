//! Pure discovery for `IIPImage` metadata and tile pyramids.

use std::str::FromStr;
use std::sync::Arc;

use crate::Vec2d;
use crate::core::discovery::{image_url, metadata, url_matches};
use crate::core::{DiscoveryError, FormatSpec, ImagePlan, ParsedResource, Request, ResolvedLevel};

const META: &str = "&OBJ=Max-size&OBJ=Tile-size&OBJ=Resolution-number";

pub const SPEC: FormatSpec = FormatSpec::new(
    "iipimage",
    &[
        image_url(needs_metadata).resolve_metadata(metadata_url),
        metadata(url_matches(is_iip)).decode(decode),
    ],
)
.with_display_name("IIPImage");

fn is_iip(uri: &str) -> bool {
    crate::core::uri::parse_uri(uri).is_ok_and(|url| {
        url.query_pairs()
            .next()
            .is_some_and(|(key, value)| key.eq_ignore_ascii_case("fif") && !value.is_empty())
    })
}

fn needs_metadata(uri: &str) -> bool {
    is_iip(uri) && !uri.ends_with(META)
}

#[allow(clippy::unnecessary_wraps)]
fn metadata_url(input: &str) -> Result<Request, DiscoveryError> {
    let base = input.split_once('&').map_or(input, |(base, _)| base);
    Ok(Request::new(format!("{base}{META}")))
}

fn decode(resource: crate::core::DiscoveryResource<'_>) -> Result<ParsedResource, DiscoveryError> {
    Metadata::try_from(resource.bytes())?
        .image_plan(resource.final_uri().trim_end_matches(META))
        .map(ParsedResource::Image)
}

pub(crate) fn viewer_image(
    server: &str,
    image: &str,
    transforms: &str,
    size: Vec2d,
    tile_size: Vec2d,
    levels: u32,
) -> Result<ImagePlan, DiscoveryError> {
    let base = viewer_base(server, image, transforms)?;
    Metadata {
        size,
        tile_size,
        levels,
    }
    .image_plan(&base)
}

pub(crate) fn viewer_descriptor_url(server: &str, image: &str, transforms: &str) -> Option<String> {
    if !transforms.is_empty() {
        return None;
    }
    let base = viewer_base(server, image, transforms).ok()?;
    if base.contains('#') || !is_iip(&base) {
        return None;
    }
    let url = metadata_url(&base).ok()?.uri;
    // Reopening the descriptor must reproduce the complete tile base, including its query.
    (url.strip_suffix(META) == Some(base.as_str())).then_some(url)
}

fn viewer_base(server: &str, image: &str, transforms: &str) -> Result<String, DiscoveryError> {
    if image.is_empty()
        || !crate::viewer::bounded_text(image, 2048)
        || !valid_transforms(transforms)
    {
        return Err(DiscoveryError::InvalidMetadata(
            "invalid IIP image or transforms".into(),
        ));
    }
    let (server, fragment) = split_fragment(server);
    let separator = if !server.contains('?') {
        "?"
    } else if server.ends_with(['?', '&']) {
        ""
    } else {
        "&"
    };
    Ok(format!(
        "{server}{separator}FIF={image}{transforms}{fragment}"
    ))
}

fn valid_transforms(transforms: &str) -> bool {
    let mut parts = transforms.split('&');
    parts.next() == Some("")
        && parts.enumerate().all(|(index, part)| {
            index < 2
                && part.split_once('=').is_some_and(|(key, value)| {
                    matches!(key, "CNT" | "CTW")
                        && !value.is_empty()
                        && crate::viewer::bounded_text(value, 256)
                })
        })
}

fn split_fragment(url: &str) -> (&str, &str) {
    url.split_at(url.find('#').unwrap_or(url.len()))
}

#[derive(Clone, Debug)]
struct Metadata {
    size: Vec2d,
    tile_size: Vec2d,
    levels: u32,
}

impl Metadata {
    fn image_plan(&self, base: &str) -> Result<ImagePlan, DiscoveryError> {
        if !(1..=u32::BITS).contains(&self.levels) {
            return Err(DiscoveryError::InvalidMetadata(
                "invalid IIP resolution count".into(),
            ));
        }
        let fragment_start = split_fragment(base).0.len();
        let base: Arc<str> = base.into();
        let levels = (0..self.levels)
            .map(|index| {
                let reverse = self.levels - index - 1;
                let size = self.size / (1_u32 << reverse);
                let base = Arc::clone(&base);
                Ok(ResolvedLevel::grid(size, self.tile_size, move |tile| {
                    let (base, fragment) = base.split_at(fragment_start);
                    Request::new(format!(
                        "{base}&JTL={index},{}{fragment}",
                        tile.row_major_ordinal
                    ))
                })?
                .with_title(Some(format!("IIP level {index}"))))
            })
            .collect::<Result<Vec<_>, DiscoveryError>>()?;
        Ok(ImagePlan::new(None, levels))
    }
}

impl FromStr for Metadata {
    type Err = DiscoveryError;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let numbers = |name: &str, minimum: usize| {
            value
                .lines()
                .filter_map(|line| {
                    let (key, raw) = line.split_once(':')?;
                    let values: Vec<_> = raw
                        .split_ascii_whitespace()
                        .filter_map(|number| number.parse::<u32>().ok())
                        .collect();
                    (key.trim().eq_ignore_ascii_case(name) && values.len() >= minimum)
                        .then_some(values)
                })
                .next_back()
        };
        let size = numbers("max-size", 2).map(|values| Vec2d {
            x: values[0],
            y: values[1],
        });
        let tile_size = numbers("tile-size", 2).map(|values| Vec2d {
            x: values[0],
            y: values[1],
        });
        let levels = numbers("resolution-number", 1).map(|values| values[0]);
        Ok(Self {
            size: size.ok_or_else(|| {
                DiscoveryError::InvalidMetadata("IIP metadata lacks Max-size".into())
            })?,
            tile_size: tile_size.ok_or_else(|| {
                DiscoveryError::InvalidMetadata("IIP metadata lacks Tile-size".into())
            })?,
            levels: levels.ok_or_else(|| {
                DiscoveryError::InvalidMetadata("IIP metadata lacks Resolution-number".into())
            })?,
        })
    }
}
impl TryFrom<&[u8]> for Metadata {
    type Error = DiscoveryError;
    fn try_from(bytes: &[u8]) -> Result<Self, Self::Error> {
        std::str::from_utf8(bytes)
            .map_err(|error| DiscoveryError::InvalidMetadata(error.to_string()))?
            .parse()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::{DiscoveredEntry, TileSource};

    #[test]
    fn lowercase_fif_urls_request_canonical_metadata() {
        let uri = "https://publications-images.artic.edu/fcgi-bin/iipsrv.fcgi?fif=osci/Renoir_11/Color_Corrected/G39094sm2.ptif&jtl=4,11";
        assert_eq!(
            metadata_url(uri).unwrap().uri,
            "https://publications-images.artic.edu/fcgi-bin/iipsrv.fcgi?fif=osci/Renoir_11/Color_Corrected/G39094sm2.ptif&OBJ=Max-size&OBJ=Tile-size&OBJ=Resolution-number"
        );
    }

    #[test]
    fn parses_metadata_levels_and_iip_tile_geometry() {
        let metadata = b"Max-size:512 512\nTile-size:256 256\nResolution-number:2";
        let catalog = decode(crate::core::DiscoveryResource::new(
            "http://test.com/&OBJ=Max-size&OBJ=Tile-size&OBJ=Resolution-number",
            metadata,
        ))
        .unwrap()
        .compile("iipimage")
        .unwrap();
        let DiscoveredEntry::Ready(image) = catalog.into_entries().pop().unwrap() else {
            panic!("IIP metadata did not produce an image")
        };
        let sizes: Vec<_> = image
            .levels
            .iter()
            .map(|level| level.source.image_size())
            .collect();
        assert_eq!(
            sizes,
            [
                Some(Vec2d { x: 256, y: 256 }),
                Some(Vec2d { x: 512, y: 512 })
            ]
        );
        let TileSource::Grid(low_plan) = &image.levels[0].source else {
            panic!("IIP levels must be grids")
        };
        let TileSource::Grid(plan) = &image.levels[1].source else {
            panic!("IIP levels must be grids")
        };
        assert_eq!((low_plan.count(), plan.count()), (1, 4));
        assert_eq!(
            crate::test_support::tile_urls(&image.levels[0]).join(","),
            "http://test.com/&JTL=0,0"
        );
        let urls = crate::test_support::tile_urls(&image.levels[1]);
        assert_eq!(urls[0], "http://test.com/&JTL=1,0");
        assert_eq!(urls[2], "http://test.com/&JTL=1,2");
    }

    fn loaded(
        server: &str,
        image: &str,
        transforms: &str,
        levels: u32,
    ) -> crate::model::ViewerSource {
        crate::model::ViewerSource::Iip {
            server: server.into(),
            image: image.into(),
            transforms: transforms.into(),
            size: crate::model::Size {
                width: 513,
                height: 257,
            },
            tile_size: crate::model::Size {
                width: 256,
                height: 128,
            },
            levels,
        }
    }

    #[test]
    fn loaded_iip_only_identifies_independently_openable_metadata() {
        let page = "https://museum.test/view";
        let server = "https://images.test/memory-iip";
        assert_eq!(
            loaded(server, "private.tif", "", 2)
                .descriptor_url(page)
                .as_deref(),
            Some(
                "https://images.test/memory-iip?FIF=private.tif&OBJ=Max-size&OBJ=Tile-size&OBJ=Resolution-number"
            )
        );
        assert_eq!(
            loaded("https://images.test/iip?", "book/a%2Fb+%26.tif", "", 2)
                .descriptor_url(page)
                .as_deref(),
            Some(
                "https://images.test/iip?FIF=book/a%2Fb+%26.tif&OBJ=Max-size&OBJ=Tile-size&OBJ=Resolution-number"
            )
        );
        for source in [
            loaded(server, "private.tif", "&CNT=2", 2),
            loaded("https://images.test/iip?token=a%2Bb", "private.tif", "", 2),
            loaded(server, "private.tif&mode=other", "", 2),
            loaded("https://images.test/iip#view", "private.tif", "", 2),
            loaded(server, &"a".repeat(2048), "", 2),
        ] {
            assert_eq!(source.descriptor_url(page), None);
            assert!(crate::viewer::compile_source(page, source).is_ok());
        }
    }

    #[test]
    fn loaded_iip_keeps_server_query_image_and_transforms() {
        let source = |levels| {
            loaded(
                "https://images.test/iipsrv?token=a%2Bb",
                "book/A%2FB%20C.tif",
                "&CNT=1.5&CTW=2,3,4",
                levels,
            )
        };
        let page = "https://museum.test/view";
        assert!(crate::viewer::compile_source(page, source(33)).is_err());
        let image = crate::viewer::compile_source(page, source(2)).unwrap();
        assert_eq!(image.levels[0].source.image_size(), Some((256, 128).into()));
        let grid = crate::test_support::grid(&image.levels[1]);
        let last = crate::test_support::grid_tile(grid, 8);
        assert_eq!(
            crate::test_support::resource_uri(&last.source),
            "https://images.test/iipsrv?token=a%2Bb&FIF=book/A%2FB%20C.tif&CNT=1.5&CTW=2,3,4&JTL=1,8"
        );
        assert_eq!(last.expected_size, Some((1, 1).into()));
    }

    #[test]
    fn metadata_parsing_reports_missing_fields_and_invalid_utf8() {
        let error = "Max-size:512 512"
            .parse::<Metadata>()
            .unwrap_err()
            .to_string();
        assert!(error.contains("Tile-size"));
        let error = Metadata::try_from(&[0xff][..]).unwrap_err().to_string();
        assert!(error.contains("UTF") || error.contains("utf"));
        let parsed: Metadata = "Max-size:23235 23968\nTile-size:256 256\nResolution-number:9"
            .parse()
            .unwrap();
        assert_eq!(parsed.size, Vec2d { x: 23235, y: 23968 });
        assert_eq!(parsed.tile_size, Vec2d { x: 256, y: 256 });
        assert_eq!(parsed.levels, 9);
    }
}
